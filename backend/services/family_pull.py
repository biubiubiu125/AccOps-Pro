"""拉入家庭组: 母号 cookies 发邀请 + 子号 cookies 自动接受 (复用 FamilyAPI RPC)。

规则 (方案):
- 前置校验: 组满 6 人拦截; 已在其他组拦截并列出; 没登录成功(cookies 为空)提示先登录。
- 临时失败自动重试 2 次; 硬失败停下、标明原因, 不自动换号。
- 拉完自动取 RT (开关默认开): 起浏览器跑 OAuth, 失败单独标记 rt_status, 不影响拉组结果。
"""
from __future__ import annotations

import asyncio
import json
import logging
import time

from core.constants import FAMILY_MAX_MEMBERS
from models.database import get_db_session
from models.orm import Account, BrowserProfile, Group
from services.operation_log import log_operation

logger = logging.getLogger(__name__)

_HARD_FAIL_KEYWORDS = ("同一国家", "地区", "已在", "配额", "已满", "受限", "restricted", "country", "region")


def _is_hard_fail(msg: str) -> bool:
    return any(k in (msg or "") for k in _HARD_FAIL_KEYWORDS)


def _cookies_of(account: Account) -> dict:
    try:
        return json.loads(account.cookies_json or "{}") or {}
    except (ValueError, TypeError):
        return {}


def validate_pull(group_id: int, account_ids: list[int]) -> dict:
    """前置校验, 返回 {group, main, eligible:[ids], blocked:[{id,email,reason}], remaining}"""
    with get_db_session() as db:
        group = db.get(Group, group_id)
        if not group:
            raise ValueError("家庭组不存在")
        if not group.main_account_id:
            raise ValueError("该组没有母号, 先设置母号")
        main = db.get(Account, group.main_account_id)
        if not main:
            raise ValueError("母号账号不存在")
        current = db.query(Account).filter(Account.family_group_id == group_id).count()
        # member_count 含系统外成员, 取较大者估算座位
        occupied = max(current, group.member_count or 0)
        remaining = max(FAMILY_MAX_MEMBERS - occupied, 0)
        eligible, blocked = [], []
        for aid in account_ids:
            acc = db.get(Account, aid)
            if not acc:
                blocked.append({"id": aid, "email": "", "reason": "账号不存在"})
            elif acc.id == main.id:
                blocked.append({"id": aid, "email": acc.email, "reason": "母号本身"})
            elif acc.family_group_id == group_id and not acc.is_family_pending:
                blocked.append({"id": aid, "email": acc.email, "reason": "已在本组"})
            elif acc.family_group_id and acc.family_group_id != group_id:
                blocked.append({"id": aid, "email": acc.email, "reason": "已在其他家庭组"})
            elif acc.status in ("unusable", "retired"):
                blocked.append({"id": aid, "email": acc.email, "reason": "账号已标记无法使用/废弃"})
            elif not _cookies_of(acc):
                blocked.append({"id": aid, "email": acc.email, "reason": "未登录成功(无cookies), 请先登录"})
            elif len(eligible) >= remaining:
                blocked.append({"id": aid, "email": acc.email, "reason": "家庭组座位不足"})
            else:
                eligible.append(aid)
        if remaining <= 0:
            raise ValueError(f"家庭组已满 ({occupied}/{FAMILY_MAX_MEMBERS})")
        if not _cookies_of(main):
            raise ValueError("母号未登录成功(无cookies), 请先登录母号")
        return {
            "group_id": group_id, "group_name": group.name,
            "main_account_id": main.id, "main_email": main.email,
            "occupied": occupied, "remaining": remaining,
            "eligible": eligible, "blocked": blocked,
        }


def _invite_with_retry(main_cookies: dict, main_id: int, email: str) -> dict:
    from services.family_api import FamilyAPI
    from services.proxy_config import get_account_proxy_url

    last = {"success": False, "error": "未知原因"}
    for attempt in range(3):  # 首发 + 重试2次
        try:
            with FamilyAPI(main_cookies, proxy_url=get_account_proxy_url(main_id)) as api:
                last = api.send_invite(email)
        except Exception as e:
            last = {"success": False, "error": str(e)[:300]}
        if last.get("success") or _is_hard_fail(last.get("error", "")):
            return last
        if attempt < 2:
            time.sleep(2)
    return last


def _accept_with_retry(child_cookies: dict, child_id: int) -> dict:
    from services.family_api import FamilyAPI, NoInvitationError
    from services.proxy_config import get_account_proxy_url

    last = {"success": False, "error": "未知原因"}
    for attempt in range(3):
        try:
            with FamilyAPI(child_cookies, proxy_url=get_account_proxy_url(child_id)) as api:
                last = api.accept_invite()
        except NoInvitationError:
            last = {"success": False, "error": "没有待接受的邀请"}
        except Exception as e:
            last = {"success": False, "error": str(e)[:300]}
        if last.get("success") or _is_hard_fail(last.get("error", "")):
            return last
        if attempt < 2:
            time.sleep(3)  # 邀请传播需要时间
    return last


def _pull_one_sync(group_id: int, main_id: int, main_cookies: dict, child_id: int) -> dict:
    """单个子号: 邀请 -> 接受 -> 落库。同步阻塞, 在 executor 里跑。"""
    from datetime import UTC, datetime

    with get_db_session() as db:
        child = db.get(Account, child_id)
        email = child.email if child else ""
        child_cookies = _cookies_of(child) if child else {}

    invite = _invite_with_retry(main_cookies, main_id, email)
    log_operation("pull_invite", account_id=child_id, account_email=email, group_id=group_id,
                  success=bool(invite.get("success")),
                  message="邀请已发送" if invite.get("success") else f"邀请失败: {invite.get('error', '')}")
    if not invite.get("success"):
        return {"id": child_id, "email": email, "success": False,
                "stage": "invite", "error": invite.get("error", "邀请失败")}

    # 先落 pending, 接受失败也能在组卡片看到待接受
    with get_db_session() as db:
        child = db.get(Account, child_id)
        if child:
            child.family_group_id = group_id
            child.is_family_pending = True
            child.updated_at = datetime.now(UTC)
            from services.roles import refresh_role
            refresh_role(child, is_main=False)

    accept = _accept_with_retry(child_cookies, child_id)
    log_operation("pull_accept", account_id=child_id, account_email=email, group_id=group_id,
                  success=bool(accept.get("success")),
                  message="已加入家庭组" if accept.get("success") else f"接受失败: {accept.get('error', '')}")
    if not accept.get("success"):
        return {"id": child_id, "email": email, "success": False,
                "stage": "accept", "error": accept.get("error", "接受失败")}

    with get_db_session() as db:
        child = db.get(Account, child_id)
        if child:
            child.family_group_id = group_id
            child.is_family_pending = False
            child.status = "" if child.status == "retired" else child.status
            child.retired_at = None
            child.updated_at = datetime.now(UTC)
            from services.group_sync import _inherit_owner_subscription
            from services.roles import refresh_role
            _inherit_owner_subscription(db, child, group_id)
            refresh_role(child, is_main=False)
        group = db.get(Group, group_id)
        if group:
            group.member_count = db.query(Account).filter(
                Account.family_group_id == group_id, Account.is_family_pending.is_(False)).count()
            group.updated_at = datetime.now(UTC)
    return {"id": child_id, "email": email, "success": True, "stage": "done", "error": ""}


async def _fetch_rt(account_id: int) -> dict:
    """拉组后自动取 RT: 起浏览器 -> OAuth -> 存凭证。失败单独标记。"""
    from services.automation import run_oauth
    from services.automation.persistence import decrypt_field, save_oauth_credential
    from services.browser import browser_manager

    with get_db_session() as db:
        acc = db.get(Account, account_id)
        if not acc:
            return {"id": account_id, "success": False, "error": "账号不存在"}
        email, password = acc.email, decrypt_field(acc.password)
        totp = decrypt_field(acc.totp_secret) or ""
        profile = db.query(BrowserProfile).filter(BrowserProfile.account_id == account_id).first()
        if not profile:
            profile = BrowserProfile(name=email, account_id=account_id)
            db.add(profile)
            db.flush()
        profile_id = profile.id
        profile_obj = db.get(BrowserProfile, profile_id)
        db.expunge(profile_obj)

    started_here = False
    try:
        if not browser_manager.is_running(profile_id):
            await browser_manager.launch(profile_obj, headless=False)
            started_here = True
        result = await run_oauth(profile_id, password=password, totp_secret=totp)
        cred = (result.extra or {}).get("credential") if result else None
        if result and result.success and cred:
            save_oauth_credential(account_id, cred)
            _mark_rt(account_id, True, "")
            log_operation("fetch_rt", account_id=account_id, success=True, message="RT 已获取")
            return {"id": account_id, "email": email, "success": True, "error": ""}
        err = (result.message if result else "OAuth 无结果")[:300]
        _mark_rt(account_id, False, err)
        log_operation("fetch_rt", account_id=account_id, success=False, message=f"取RT失败: {err}")
        return {"id": account_id, "email": email, "success": False, "error": err}
    except Exception as e:
        _mark_rt(account_id, False, str(e)[:300])
        log_operation("fetch_rt", account_id=account_id, success=False, message=f"取RT异常: {e}")
        return {"id": account_id, "email": email, "success": False, "error": str(e)[:300]}
    finally:
        if started_here:
            try:
                await browser_manager.stop(profile_id)
            except Exception:
                pass


def _mark_rt(account_id: int, ok: bool, err: str) -> None:
    try:
        with get_db_session() as db:
            acc = db.get(Account, account_id)
            if acc:
                acc.rt_status = "ok" if ok else "failed"
                acc.rt_error = "" if ok else err
    except Exception as e:
        logger.warning("[pull] 标记 rt_status 失败: %s", e)


async def pull_accounts_to_group(group_id: int, account_ids: list[int],
                                 auto_rt: bool | None = None) -> dict:
    """批量拉入: 校验 -> 逐个邀请+接受 -> 成功者自动取RT。"""
    if auto_rt is None:
        from services.runtime_config import get_bool
        auto_rt = get_bool("auto_rt_enabled")
    check = validate_pull(group_id, account_ids)
    with get_db_session() as db:
        main = db.get(Account, check["main_account_id"])
        main_cookies = _cookies_of(main)
    loop = asyncio.get_running_loop()
    results = []
    for child_id in check["eligible"]:
        results.append(await loop.run_in_executor(
            None, _pull_one_sync, group_id, check["main_account_id"], main_cookies, child_id))
    rt_results = []
    if auto_rt:
        for r in results:
            if r["success"]:
                rt_results.append(await _fetch_rt(r["id"]))
    return {
        "group_id": group_id, "remaining_before": check["remaining"],
        "blocked": check["blocked"], "results": results, "rt_results": rt_results,
        "success_count": sum(1 for r in results if r["success"]),
        "fail_count": sum(1 for r in results if not r["success"]),
    }
