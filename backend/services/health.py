"""账号健康巡检: 用保存的 cookies 查存活/订阅/家庭组, 不自动重登 (省代理流量)。

结果落 health_status: ok / cookies_expired / invalid / error。
定期自动巡检由设置开关 health_auto_enabled 控制 (默认关), app lifespan 后台任务驱动。
"""
from __future__ import annotations

import asyncio
import json
import logging
from datetime import UTC, datetime

from models.database import get_db_session
from models.orm import Account
from services.operation_log import log_operation

logger = logging.getLogger(__name__)


def _check_one_sync(account_id: int) -> dict:
    from services.automation.core.discover import _discover_from_cookies
    from services.automation.persistence import save_subscription_status
    from services.proxy_config import get_account_proxy_url

    with get_db_session() as db:
        acc = db.get(Account, account_id)
        if not acc:
            return {"id": account_id, "email": "", "health_status": "invalid", "error": "账号不存在"}
        email, cookies_json = acc.email, acc.cookies_json or ""
    try:
        cookies = json.loads(cookies_json or "{}") or {}
    except (ValueError, TypeError):
        cookies = {}
    if not cookies:
        status, err = "cookies_expired", "无 cookies, 需登录"
    else:
        result = _discover_from_cookies(cookies, proxy_url=get_account_proxy_url(account_id))
        if result.success:
            status, err = "ok", ""
            if result.subscription_status:
                save_subscription_status(account_id, result.subscription_status,
                                         result.subscription_expiry,
                                         getattr(result, "subscription_tier", ""))
        elif result.cookies_expired:
            status, err = "cookies_expired", result.message
        else:
            status, err = "error", result.message
    with get_db_session() as db:
        acc = db.get(Account, account_id)
        if acc:
            acc.health_status = status
            acc.health_error = err[:500]
            acc.health_checked_at = datetime.now(UTC)
            acc.updated_at = datetime.now(UTC)
    log_operation("health", account_id=account_id, account_email=email,
                  success=(status == "ok"), message=f"巡检: {status} {err}".strip())
    return {"id": account_id, "email": email, "health_status": status, "error": err}


async def run_health_check(account_ids: list[int] | None = None) -> dict:
    """巡检指定账号; 不传则巡检全部家庭组成员 (含母号)。"""
    if not account_ids:
        with get_db_session() as db:
            account_ids = [a.id for a in db.query(Account)
                           .filter(Account.family_group_id.isnot(None)).all()]
    loop = asyncio.get_running_loop()
    results = []
    for aid in account_ids:
        results.append(await loop.run_in_executor(None, _check_one_sync, aid))
    return {
        "total": len(results),
        "ok": sum(1 for r in results if r["health_status"] == "ok"),
        "cookies_expired": sum(1 for r in results if r["health_status"] == "cookies_expired"),
        "invalid": sum(1 for r in results if r["health_status"] == "invalid"),
        "error": sum(1 for r in results if r["health_status"] == "error"),
        "results": results,
    }
