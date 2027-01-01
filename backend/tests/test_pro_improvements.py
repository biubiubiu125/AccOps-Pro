"""AccOps-Pro 完善方案: 等级识别 / 角色推导 / RT导出格式 纯逻辑测试。"""
import json
from types import SimpleNamespace

from services.family_api import parse_subscription_html
from services.roles import derive_role


def _acc(**kw):
    base = dict(role="", role_manual=False, subscription_tier="", subscription_source="",
                subscription_status="", family_group_id=None)
    base.update(kw)
    return SimpleNamespace(**base)


def test_parse_ultra_20x():
    r = parse_subscription_html('<div class="SeZS9d">Google AI Ultra (30 TB)</div> Renews on Mar 23, 2026')
    assert r["tier"] == "ultra_20x" and r["status"] == "ultra" and r["renew_date"] == "2026年3月23日"


def test_parse_ultra_5x_and_pro_and_free():
    assert parse_subscription_html("Google AI Ultra")["tier"] == "ultra_5x"
    assert parse_subscription_html('<div class="SeZS9d">Google AI Pro (2 TB)</div>')["tier"] == "pro"
    assert parse_subscription_html("nothing")["tier"] == "free"


def test_derive_role():
    assert derive_role(_acc(subscription_tier="ultra_20x", subscription_source="own")) == "mother"
    assert derive_role(_acc(subscription_tier="ultra_20x", subscription_source="shared",
                            family_group_id=1)) == "member"
    assert derive_role(_acc(family_group_id=1), is_main=True) == "mother"
    assert derive_role(_acc()) == "white"
    # 手动标优先
    assert derive_role(_acc(role="white", role_manual=True,
                            subscription_tier="ultra_20x", subscription_source="own")) == "white"


def test_rt_export_formats(monkeypatch):
    import services.rt_export as rx

    cred = {"type": "antigravity", "refresh_token": "1//0gtest", "access_token": "ya29.x"}
    rows = [
        SimpleNamespace(email="a@gmail.com", oauth_credential_json=json.dumps(cred),
                        family_group_id=None, role="", role_manual=False,
                        subscription_tier="", subscription_source="", subscription_status=""),
        SimpleNamespace(email="b@gmail.com", oauth_credential_json="",
                        family_group_id=None, role="", role_manual=False,
                        subscription_tier="", subscription_source="", subscription_status=""),
    ]

    class FakeQuery:
        def filter(self, *a):
            return self

        def order_by(self, *a):
            return self

        def all(self):
            return rows

    class FakeDB:
        def query(self, *a):
            return FakeQuery()

        def __enter__(self):
            return self

        def __exit__(self, *a):
            pass

    monkeypatch.setattr(rx, "get_db_session", lambda: FakeDB())
    monkeypatch.setattr(rx, "log_operation", lambda *a, **k: None)

    r = rx.export_rt("email_rt", account_ids=[1, 2])
    assert r["content"] == "a@gmail.com----1//0gtest\n" and r["skipped"] == 1
    r = rx.export_rt("rt_only", account_ids=[1, 2])
    assert r["content"] == "1//0gtest\n"
    r = rx.export_rt("json", account_ids=[1, 2])
    assert json.loads(r["content"])["refresh_token"] == "1//0gtest"
