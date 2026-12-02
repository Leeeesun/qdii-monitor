import json
import math
import os
import subprocess
import sys
import types
import unittest
from unittest import mock

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(REPO_ROOT, "scripts")
FIXTURE_PATH = os.path.join(REPO_ROOT, "tests", "fixtures", "real_notices.json")


def _install_optional_stubs():
    """允许在未安装 akshare/pandas/requests/bs4 的纯标准库环境中离线运行单测。"""
    if "akshare" not in sys.modules:
        try:
            import akshare  # noqa: F401
        except ModuleNotFoundError:
            sys.modules["akshare"] = types.ModuleType("akshare")

    if "pandas" not in sys.modules:
        try:
            import pandas  # noqa: F401
        except ModuleNotFoundError:
            pd_mod = types.ModuleType("pandas")

            def _isna(val):
                if val is None:
                    return True
                if isinstance(val, float) and math.isnan(val):
                    return True
                return False

            pd_mod.isna = _isna
            pd_mod.notna = lambda val: not _isna(val)
            sys.modules["pandas"] = pd_mod

    if "requests" not in sys.modules:
        try:
            import requests  # noqa: F401
        except ModuleNotFoundError:
            req_mod = types.ModuleType("requests")

            class _DummySession:
                def __init__(self):
                    self.headers = {}

                def get(self, *args, **kwargs):
                    raise RuntimeError("offline test must mock http_get_with_retry")

            req_mod.Session = _DummySession
            sys.modules["requests"] = req_mod

    if "bs4" not in sys.modules:
        try:
            import bs4  # noqa: F401
        except ModuleNotFoundError:
            bs4_mod = types.ModuleType("bs4")
            bs4_mod.BeautifulSoup = object
            sys.modules["bs4"] = bs4_mod


_install_optional_stubs()
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import fetch_funds as ff  # noqa: E402


class _FakeResponse:
    def __init__(self, payload, status_code=200):
        self._payload = payload
        self.status_code = status_code

    def json(self):
        return self._payload


class OfflineNoticeMockMixin:
    @classmethod
    def setUpClass(cls):
        with open(FIXTURE_PATH, "r", encoding="utf-8") as f:
            cls.fixture = json.load(f)
        with open(os.path.join(REPO_ROOT, "data", "direct_overrides.json"), "r", encoding="utf-8") as f:
            cls.direct_overrides = json.load(f)
        with open(os.path.join(REPO_ROOT, "data", "agency_overrides.json"), "r", encoding="utf-8") as f:
            cls.agency_overrides = json.load(f)

    def _mock_http_get(self, jjgg_override=None, bodies_override=None):
        jjgg_map = jjgg_override if jjgg_override is not None else self.fixture["jjgg"]
        bodies_map = dict(self.fixture["bodies"])
        if bodies_override:
            bodies_map.update(bodies_override)

        def _fake_get(url, params=None, timeout=8, retries=2, backoff=(0.8, 1.6)):
            params = params or {}
            if "f10/JJGG" in url:
                code = str(params.get("fundcode", ""))
                tp = str(params.get("type", 5))
                items = (jjgg_map.get(code) or {}).get(tp) or []
                return _FakeResponse({"Data": items})
            if "api/content/ann" in url:
                art_code = str(params.get("art_code", ""))
                body = bodies_map.get(art_code, "")
                return _FakeResponse({"data": {"notice_content": body}})
            raise AssertionError(f"Unexpected live URL in offline test: {url}")

        return mock.patch.object(ff, "http_get_with_retry", side_effect=_fake_get)


class TestTitleMatchingP01(OfflineNoticeMockMixin, unittest.TestCase):
    def test_split_verb_object_suspend_titles_match(self):
        self.assertTrue(
            ff.is_limit_notice_title(
                "关于暂停招商纳斯达克100交易型开放式指数证券投资基金发起式联接基金(QDII)申购(含定期定额投资)业务的公告"
            )
        )
        self.assertTrue(
            ff.is_limit_notice_title(
                "关于在基金管理人直销电子交易平台暂停华夏纳斯达克100交易型开放式指数证券投资基金发起式联接基金(QDII)人民币申购业务的公告"
            )
        )
        self.assertTrue(
            ff.is_limit_notice_title(
                "关于在基金管理人直销电子交易平台暂停华夏标普500交易型开放式指数证券投资基金发起式联接基金(QDII)人民币申购业务的公告"
            )
        )
        self.assertTrue(
            ff.is_limit_notice_title(
                "华夏纳斯达克100交易型开放式指数证券投资基金发起式联接基金(QDII)恢复在代销机构办理申购及定期定额申购业务以及限制申购和定期定额申购业务的公告"
            )
        )
        self.assertTrue(
            ff.is_limit_notice_title(
                "关于取消某QDII基金在代销机构大额申购限制的公告"
            )
        )
        self.assertTrue(
            ff.is_limit_notice_title(
                "关于暂停在非直销销售机构办理某QDII基金申购业务的公告"
            )
        )
        self.assertTrue(
            ff.is_limit_notice_title(
                "关于调整某QDII基金在直销网上交易系统大额申购限额的公告"
            )
        )

    def test_non_quota_and_redemption_only_titles_excluded(self):
        excluded_titles = [
            # 纯赎回公告
            "关于嘉实纳斯达克100交易型开放式指数证券投资基金发起式联接基金(QDII)2026年11月26日暂停赎回业务的公告",
            # 终止/暂停某代销机构合作
            "招商基金管理有限公司关于终止浦领基金销售有限公司办理旗下基金销售业务的公告",
            "万家基金管理有限公司关于暂停江苏汇林保大基金销售有限公司办理旗下基金相关销售业务的公告",
            "关于终止某代销机构合作及办理旗下基金申购、定投业务的公告",
            "建信基金管理有限责任公司关于新增中国银行为公司旗下部分开放式基金代销机构的公告",
            # 系统维护
            "国泰基金管理有限公司关于直销系统升级维护暂停网上交易系统服务的通知",
            "华夏基金管理有限公司关于暂停部分电子交易的服务提示",
            "关于系统维护期间暂停申购及定投服务的通知",
            # 基金合同修订 / 投资起点 / 费率优惠
            "招商基金管理有限公司关于旗下部分基金增加T类基金份额并修订基金合同等法律文件的公告",
            "长信基金管理有限责任公司关于调整旗下部分基金在“长金通”网上直销平台及直销柜台的定期定额及定期不定额投资起点的公告",
            "关于调整旗下基金最低申购金额及定投申购起点的公告",
            "关于公司旗下部分开放式基金参加交通银行认购申购定投申购费率优惠活动的公告",
        ]
        for title in excluded_titles:
            with self.subTest(title=title):
                self.assertFalse(ff.is_limit_notice_title(title))


class TestIncidentAndControlGroups(OfflineNoticeMockMixin, unittest.TestCase):
    def test_incident_019547_and_019548_three_notice_sequence(self):
        """真实事故序列：11-24 节假日 + 10-14 动宾分离全渠道暂停 + 09-01 旧直销 10 元。"""
        with self._mock_http_get():
            for code, share_class in (("019547", "A"), ("019548", "C")):
                with self.subTest(code=code):
                    notice = ff.fetch_latest_limit_notice(code, share_class, {})
                    self.assertEqual(notice["quota_date"], "2026-10-14")
                    self.assertEqual(notice["holiday_date"], "2026-11-24")
                    self.assertTrue(notice["is_full_suspend"])
                    self.assertFalse(notice["direct_open_on_agency_suspend"])
                    self.assertIsNone(notice["channel_limits"]["direct"])

                    normal_limits = {}
                    quota = ff.resolve_fund_quota(
                        code=code,
                        share_class=share_class,
                        raw_limit_val=0.0,
                        raw_status="暂停申购",
                        notice=notice,
                        normal_limits=normal_limits,
                        agency_overrides=self.agency_overrides,
                        direct_overrides=self.direct_overrides,
                        today_bj_str="2026-12-02",
                    )
                    self.assertEqual(quota["agency_limit_text"], "暂停申购")
                    self.assertEqual(quota["agency_limit_num"], 0)
                    self.assertEqual(quota["direct_limit_text"], "暂停申购")
                    self.assertEqual(quota["direct_limit_num"], 0)
                    self.assertEqual(quota["direct_source"], "same_as_agency")
                    self.assertEqual(quota["notice_date"], "2026-10-14")
                    self.assertEqual(ff.compute_fund_history_quota(quota), (0, "stop"))

    def test_control_group_018966_htf(self):
        """对照组 018966（汇添富）：暂停申购，is_full_suspend=True，same_as_agency。"""
        with self._mock_http_get():
            notice = ff.fetch_latest_limit_notice("018966", "A", {})
            self.assertEqual(notice["quota_date"], "2026-09-24")
            self.assertTrue(notice["is_full_suspend"])
            quota = ff.resolve_fund_quota(
                code="018966",
                share_class="A",
                raw_limit_val=0.0,
                raw_status="暂停申购",
                notice=notice,
                normal_limits={},
                agency_overrides=self.agency_overrides,
                direct_overrides=self.direct_overrides,
                today_bj_str="2026-12-02",
            )
            self.assertEqual(quota["agency_limit_text"], "暂停申购")
            self.assertEqual(quota["direct_limit_text"], "暂停申购")
            self.assertEqual(quota["direct_source"], "same_as_agency")
            self.assertEqual(quota["notice_date"], "2026-09-24")

    def test_huaxia_015299_and_018064_update_notice_date_keep_suspend(self):
        """华夏 015299/018064：捕获 2026-08-07 动宾分离暂停公告，notice_date=2026-08-07，仍为暂停申购。"""
        with self._mock_http_get():
            for code in ("015299", "018064"):
                with self.subTest(code=code):
                    notice = ff.fetch_latest_limit_notice(code, "A", {})
                    self.assertEqual(notice["quota_date"], "2026-08-07")
                    self.assertFalse(notice["direct_open_on_agency_suspend"])
                    quota = ff.resolve_fund_quota(
                        code=code,
                        share_class="A",
                        raw_limit_val=0.0,
                        raw_status="暂停申购",
                        notice=notice,
                        normal_limits={},
                        agency_overrides=self.agency_overrides,
                        direct_overrides=self.direct_overrides,
                        today_bj_str="2026-12-02",
                    )
                    self.assertEqual(quota["agency_limit_text"], "暂停申购")
                    self.assertEqual(quota["direct_limit_text"], "暂停申购")
                    self.assertEqual(quota["direct_source"], "same_as_agency")
                    self.assertEqual(quota["notice_date"], "2026-08-07")


class TestChannelPriorityP02(OfflineNoticeMockMixin, unittest.TestCase):
    def test_stale_direct_notice_cannot_override_agency_suspend(self):
        """P0-2 兜底：即使漏掉 10-14 公告，仅有 09-01 旧直销 10 元公告，代销暂停时直销也必须 same_as_agency 暂停。"""
        jjgg_without_1014 = {
            "019547": {
                "5": [it for it in self.fixture["jjgg"]["019547"]["5"] if it["ID"] != "AN202610141830429114"],
                "0": [],
            }
        }
        with self._mock_http_get(jjgg_override=jjgg_without_1014):
            notice = ff.fetch_latest_limit_notice("019547", "A", {})
            self.assertEqual(notice["quota_date"], "2026-09-01")
            self.assertEqual(notice["channel_limits"]["direct"], 10)
            self.assertFalse(notice["direct_open_on_agency_suspend"])

            quota = ff.resolve_fund_quota(
                code="019547",
                share_class="A",
                raw_limit_val=0.0,
                raw_status="暂停申购",
                notice=notice,
                normal_limits={},
                agency_overrides=self.agency_overrides,
                direct_overrides=self.direct_overrides,
                today_bj_str="2026-12-02",
            )
            self.assertEqual(quota["direct_limit_text"], "暂停申购")
            self.assertEqual(quota["direct_limit_num"], 0)
            self.assertEqual(quota["direct_source"], "same_as_agency")

    def test_explicit_agency_suspend_direct_retained_allows_notice_diff(self):
        """最新公告显式写明“非直销/代销暂停，直销保留 50 元”时，允许 notice_diff。"""
        aid = "AN_TEST_AGENCY_STOP_DIRECT_50"
        jjgg = {
            "999001": {
                "5": [{"ID": aid, "PUBLISHDATE": "2026-12-01", "TITLE": "关于调整某QDII基金非直销机构申购业务及直销限额的公告"}],
                "0": [],
            }
        }
        body = (
            "本基金管理人决定自2026年12月1日起暂停本基金在非直销机构（代销机构）的申购及定期定额投资业务。"
            "在本公司直销渠道仍保留申购业务，单日单个基金账户累计申购金额不得超过50元。"
        )
        with self._mock_http_get(jjgg_override=jjgg, bodies_override={aid: body}):
            notice = ff.fetch_latest_limit_notice("999001", "A", {})
            self.assertFalse(notice["is_full_suspend"])
            self.assertTrue(notice["direct_open_on_agency_suspend"])
            self.assertEqual(notice["channel_limits"]["direct"], 50)

            quota = ff.resolve_fund_quota(
                code="999001",
                share_class="A",
                raw_limit_val=0.0,
                raw_status="暂停申购",
                notice=notice,
                normal_limits={},
                agency_overrides={},
                direct_overrides={},
                today_bj_str="2026-12-02",
            )
            self.assertEqual(quota["agency_limit_num"], 0)
            self.assertEqual(quota["direct_limit_num"], 50)
            self.assertEqual(quota["direct_limit_text"], "50 元")
            self.assertEqual(quota["direct_source"], "notice_diff")

    def test_explicit_resume_direct_allows_notice_diff(self):
        """最新公告显式写明“恢复直销申购”并设定 100 元限额时，允许 notice_diff。"""
        aid = "AN_TEST_RESUME_DIRECT_100"
        jjgg = {
            "999002": {
                "5": [{"ID": aid, "PUBLISHDATE": "2026-12-01", "TITLE": "关于在基金管理人直销电子交易平台恢复并限制某QDII基金人民币申购业务的公告"}],
                "0": [],
            }
        }
        body = (
            "本基金管理人决定自2026年12月1日起在基金管理人直销电子交易平台恢复本基金人民币申购业务，"
            "单个基金账户单日累计申购金额上限为100元。本基金在代销机构仍暂停办理申购业务。"
        )
        with self._mock_http_get(jjgg_override=jjgg, bodies_override={aid: body}):
            notice = ff.fetch_latest_limit_notice("999002", "A", {})
            self.assertFalse(notice["is_full_suspend"])
            self.assertTrue(notice["direct_open_on_agency_suspend"])
            self.assertEqual(notice["channel_limits"]["direct"], 100)

            quota = ff.resolve_fund_quota(
                code="999002",
                share_class="A",
                raw_limit_val=0.0,
                raw_status="暂停申购",
                notice=notice,
                normal_limits={},
                agency_overrides={},
                direct_overrides={},
                today_bj_str="2026-12-02",
            )
            self.assertEqual(quota["direct_limit_num"], 100)
            self.assertEqual(quota["direct_limit_text"], "100 元")
            self.assertEqual(quota["direct_source"], "notice_diff")

    def test_non_direct_substring_does_not_false_trigger_direct_open(self):
        """‘非直销’不应被误匹配为‘直销’；单句内‘非直销暂停，直销保留’与‘暂停直销’均应准确识别。"""
        sem_non_direct_resume = ff.analyze_notice_suspend_semantics(
            "自2026年12月1日起恢复非直销机构申购业务。",
            title="关于恢复非直销机构某QDII基金申购业务的公告",
            channel_limits={"direct": None, "agency": 100, "default": None, "direct_any": None},
        )
        self.assertFalse(sem_non_direct_resume["direct_open_on_agency_suspend"])

        sem_same_sentence = ff.analyze_notice_suspend_semantics(
            "自2026年12月1日起，本基金在非直销机构暂停申购业务，在本公司直销渠道保留50元限额。",
            title="关于调整某QDII基金申购业务的公告",
            channel_limits={"direct": 50, "agency": None, "default": None, "direct_any": 50},
        )
        self.assertTrue(sem_same_sentence["direct_open_on_agency_suspend"])

        sem_direct_paused = ff.analyze_notice_suspend_semantics(
            "本基金在代销机构暂停申购业务。自2026年12月1日起暂停本公司直销渠道申购业务。",
            title="关于暂停某QDII基金直销申购业务的公告",
            channel_limits={"direct": 50, "agency": None, "default": None, "direct_any": 50},
        )
        self.assertFalse(sem_direct_paused["direct_open_on_agency_suspend"])

    def test_normal_open_channel_diff_ccb_dacheng_wanjia(self):
        """正常开放渠道差异：建信/大成/万家 direct 仍为 notice_diff。"""
        cases = [
            # code, share_class, raw_limit_val, raw_status, exp_agency, exp_direct, exp_source
            ("539001", "A", 10.0, "限大额", 10, 50, "notice_diff"),
            ("023422", "D", 10.0, "限大额", 10, 10, "notice_diff"),
            ("000834", "A", 5.0, "限大额", 5, 50, "notice_diff"),
            ("096001", "A", 50.0, "限大额", 50, 500, "notice_diff"),
            ("019441", "A", 5.0, "限大额", 5, 100, "notice_diff"),
        ]
        with self._mock_http_get():
            for code, sc, raw_lim, raw_st, exp_a, exp_d, exp_src in cases:
                with self.subTest(code=code):
                    notice = ff.fetch_latest_limit_notice(code, sc, {})
                    self.assertFalse(notice["is_full_suspend"])
                    quota = ff.resolve_fund_quota(
                        code=code,
                        share_class=sc,
                        raw_limit_val=raw_lim,
                        raw_status=raw_st,
                        notice=notice,
                        normal_limits={},
                        agency_overrides=self.agency_overrides,
                        direct_overrides=self.direct_overrides,
                        today_bj_str="2026-12-02",
                    )
                    self.assertEqual(quota["agency_limit_num"], exp_a)
                    self.assertEqual(quota["direct_limit_num"], exp_d)
                    self.assertEqual(quota["direct_source"], exp_src)
                    self.assertEqual(ff.compute_fund_history_quota(quota), (max(exp_a, exp_d), "open"))

    def test_manual_no_direct_channel_preserved(self):
        """天弘 D 类（manual None）：无直销渠道，保持 None / '—'，不被代销暂停覆写。"""
        with self._mock_http_get():
            notice = ff.fetch_latest_limit_notice("022525", "D", {})
            quota = ff.resolve_fund_quota(
                code="022525",
                share_class="D",
                raw_limit_val=0.0,
                raw_status="暂停申购",
                notice=notice,
                normal_limits={},
                agency_overrides=self.agency_overrides,
                direct_overrides=self.direct_overrides,
                today_bj_str="2026-12-02",
            )
            self.assertIsNone(quota["direct_limit_num"])
            self.assertEqual(quota["direct_limit_text"], "—")
            self.assertEqual(quota["direct_source"], "manual")


class TestTClassHolidayAndHistory(OfflineNoticeMockMixin, unittest.TestCase):
    def test_t_class_030959_open_then_suspend(self):
        """T 类 030959：12-01 仅有限额公告时补数 10,000 元；12-02 发布暂停公告后回落暂停申购。"""
        jjgg_1201 = {
            "030959": {
                "5": [it for it in self.fixture["jjgg"]["030959"]["5"] if it["PUBLISHDATE"] <= "2026-12-01"],
                "0": [],
            }
        }
        with self._mock_http_get(jjgg_override=jjgg_1201):
            n1 = ff.fetch_latest_limit_notice("030959", "T", {})
            self.assertFalse(n1["is_full_suspend"])
            q1 = ff.resolve_fund_quota(
                code="030959",
                share_class="T",
                raw_limit_val=0.0,
                raw_status="",
                notice=n1,
                normal_limits={},
                agency_overrides={},
                direct_overrides={},
                today_bj_str="2026-12-01",
            )
            self.assertEqual(q1["agency_limit_num"], 10000)
            self.assertEqual(q1["direct_limit_num"], 10000)
            self.assertEqual(ff.compute_fund_history_quota(q1), (10000, "open"))

        with self._mock_http_get():
            n2 = ff.fetch_latest_limit_notice("030959", "T", {})
            self.assertTrue(n2["is_full_suspend"])
            q2 = ff.resolve_fund_quota(
                code="030959",
                share_class="T",
                raw_limit_val=0.0,
                raw_status="",
                notice=n2,
                normal_limits={},
                agency_overrides={},
                direct_overrides={},
                today_bj_str="2026-12-02",
            )
            self.assertEqual(q2["agency_limit_num"], 0)
            self.assertEqual(q2["direct_limit_num"], 0)
            self.assertEqual(q2["direct_source"], "same_as_agency")
            self.assertEqual(ff.compute_fund_history_quota(q2), (0, "stop"))

    def test_holiday_suspend_pauses_open_fund_and_records_stop(self):
        """节假日暂停期（2026-11-26）：原开放基金代销与直销均暂停，fund_history 记 stop。"""
        with self._mock_http_get():
            # 用 019547 的 11-24 节假日公告测试原开放基金在节假日当天的行为
            notice = ff.fetch_latest_limit_notice("019547", "A", {})
            normal_limits = {}
            q_hol = ff.resolve_fund_quota(
                code="000834",
                share_class="A",
                raw_limit_val=5.0,
                raw_status="限大额",
                notice=notice,
                normal_limits=normal_limits,
                agency_overrides={},
                direct_overrides=self.direct_overrides,
                today_bj_str="2026-11-26",
            )
            self.assertEqual(q_hol["status"], "节假日/临时暂停")
            self.assertEqual(q_hol["agency_limit_num"], 0)
            self.assertEqual(q_hol["direct_limit_num"], 0)
            self.assertEqual(q_hol["direct_source"], "same_as_agency")
            self.assertEqual(ff.compute_fund_history_quota(q_hol), (0, "stop"))

    def test_fund_history_status_never_open_when_suspended(self):
        """fund_history 状态判定：暂停/封闭状态绝不记 open。"""
        self.assertEqual(
            ff.compute_fund_history_quota({"status": "暂停申购", "agency_limit_num": 0, "direct_limit_num": 10}),
            (0, "stop"),
        )
        self.assertEqual(
            ff.compute_fund_history_quota({"status": "节假日/临时暂停", "agency_limit_num": 0, "direct_limit_num": 0}),
            (0, "stop"),
        )
        self.assertEqual(
            ff.compute_fund_history_quota({"status": "封闭期", "agency_limit_num": 0, "direct_limit_num": 0}),
            (0, "stop"),
        )
        self.assertEqual(
            ff.compute_fund_history_quota({"status": "其他平台可买(据公告)", "agency_limit_num": None, "direct_limit_num": 200}),
            (200, "open"),
        )


class TestCronSnapshotDiff(unittest.TestCase):
    def test_cron_js_snapshot_diff_via_node(self):
        """调用 Node.js 运行 tests/test_cron.mjs，离线验证 cron.js 12-01 快照比对。"""
        proc = subprocess.run(
            ["node", "--test", os.path.join(REPO_ROOT, "tests", "test_cron.mjs")],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"node --test tests/test_cron.mjs failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}",
        )


if __name__ == "__main__":
    unittest.main()
