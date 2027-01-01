"""自动化操作的持久化辅助：cookies / OAuth 凭证 / 订阅状态落库。"""
from __future__ import annotations

import json
import logging
from datetime import UTC, datetime

from models.database import get_db_session
from models.orm import Account, Group
from services.account import update_account_fields
from services.automation.core.discover import discover_family_by_cookies
from services.browser import browser_manager

logger = logging.getLogger(__name__)


def decrypt_field(value: str) -> str:
    """获取数据库字段值 (不再加密, 直接返回)"""
    return value or ""


def save_browser_cookies(account_id: int, profile_id: int) -> None:
    """从运行中的浏览器提取 cookies 并保存到数据库"""
    try:
        cookies = browser_manager.get_cookies(profile_id)
        if not cookies:
            return
        update_account_fields(account_id, cookies_json=json.dumps(cookies))
        logger.info(f"[cookies] 已保存 {len(cookies)} 个 cookies → account #{account_id}")
    except Exception as e:
        logger.warning(f"[cookies] 保存失败: {e}")


def save_oauth_credential(account_id: int, credential: dict) -> None:
    """保存 OAuth 认证 JSON 到数据库"""
    try:
        with get_db_session() as db:
            account = db.query(Account).filter(Account.id == account_id).first()
            if not account:
                return
            if "email" not in credential:
                credential["email"] = account.email
            account.oauth_credential_json = json.dumps(credential)
            account.updated_at = datetime.now(UTC)
        logger.info(f"[oauth] 已保存 OAuth 凭证 → account #{account_id}")
    except Exception as e:
        logger.warning(f"[oauth] 保存 OAuth 凭证失败: {e}")


def sync_account_state_after_login(
    account_id: int,
    profile_id: int,
    email: str,
    password: str,
    totp_secret: str = "",
    recovery_email: str = "",
) -> None:
    """登录成功后立即同步账号状态（订阅、地区），但不修改已有的分组关系。"""
    try:
        cookies = browser_manager.get_cookies(profile_id)
        if not cookies:
            logger.warning(f"[login-sync] account #{account_id} 未获取到 cookies，跳过状态同步")
            return

        result = discover_family_by_cookies(
            account_id,
            json.dumps(cookies),
            profile_id,
            email,
            password,
            totp_secret,
            recovery_email,
        )
        if not result.success:
            logger.warning(f"[login-sync] account #{account_id} 状态同步失败: {result.message}")
            return

        save_subscription_status(account_id, result.subscription_status, result.subscription_expiry, getattr(result, "subscription_tier", ""))
    except Exception as e:
        logger.warning(f"[login-sync] account #{account_id} 状态同步异常: {e}")


def record_login_start(account_id: int) -> None:
    """登录开始时标记 logging, 刷新页面也能看到进行中状态。"""
    try:
        with get_db_session() as db:
            account = db.query(Account).filter(Account.id == account_id).first()
            if not account:
                return
            account.login_status = "logging"
            account.last_login_at = datetime.now(UTC)
            account.login_error = ""
    except Exception as e:
        logger.warning(f"[login-status] 记录开始失败: {e}")


def record_login_result(account_id: int, success: bool, message: str = "") -> None:
    """记录最近一次登录结果, 供账号列表状态列显示。"""
    try:
        with get_db_session() as db:
            account = db.query(Account).filter(Account.id == account_id).first()
            if not account:
                return
            account.login_status = "success" if success else "failed"
            account.last_login_at = datetime.now(UTC)
            account.login_error = "" if success else (message or "")[:500]
    except Exception as e:
        logger.warning(f"[login-status] 记录失败: {e}")


def handle_login_success(
    account_id: int,
    profile_id: int,
    email: str,
    password: str,
    totp_secret: str = "",
    recovery_email: str = "",
) -> None:
    """登录成功后的统一收尾：保存 cookies 并同步账号状态。"""
    save_browser_cookies(account_id, profile_id)
    sync_account_state_after_login(
        account_id,
        profile_id,
        email,
        password,
        totp_secret,
        recovery_email,
    )


def save_subscription_status(account_id: int, subscription_status: str, subscription_expiry: str = "",
                             subscription_tier: str = "") -> None:
    """保存订阅等级到数据库; 母号付费订阅以 shared 传播给同组子号。

    source 判定: 组内非主号查到的付费等级视为家庭共享(shared);
    主号或不在组内的付费等级视为自有(own)。free 清空 source。
    """
    if not subscription_status and not subscription_tier:
        return
    tier = subscription_tier or {"ultra": "ultra_5x", "pro": "pro", "free": "free"}.get(subscription_status, "")
    status = subscription_status or ("ultra" if tier.startswith("ultra") else tier)
    try:
        with get_db_session() as db:
            account = db.query(Account).filter(Account.id == account_id).first()
            if not account:
                return
            group = db.query(Group).filter(Group.id == account.family_group_id).first() if account.family_group_id else None
            is_main = bool(group and group.main_account_id == account.id)
            if tier in ("pro", "ultra_5x", "ultra_20x"):
                source = "shared" if (group and not is_main) else "own"
            else:
                source = ""
            account.subscription_status = status
            account.subscription_tier = tier
            account.subscription_source = source
            if subscription_expiry:
                account.subscription_expiry = subscription_expiry
            account.updated_at = datetime.now(UTC)
            from services.roles import refresh_role
            refresh_role(account, is_main=is_main)
            logger.info(f"[subscription] account #{account_id} → {tier}({source or '-'}) {subscription_expiry}")

            # 母号自有付费订阅 → 以 shared 传播给同组子号
            if source == "own" and group and is_main:
                members = (
                    db.query(Account)
                    .filter(Account.family_group_id == group.id, Account.id != account.id)
                    .all()
                )
                for m in members:
                    # 子号自己有自有订阅的不覆盖
                    if getattr(m, "subscription_source", "") == "own" and (m.subscription_tier or "") in ("pro", "ultra_5x", "ultra_20x"):
                        continue
                    m.subscription_status = status
                    m.subscription_tier = tier
                    m.subscription_source = "shared"
                    if subscription_expiry:
                        m.subscription_expiry = subscription_expiry
                    m.updated_at = datetime.now(UTC)
                    refresh_role(m, is_main=False)
                if members:
                    logger.info(f"[subscription] {tier} 已以共享传播给 {len(members)} 个子号")
    except Exception as e:
        logger.warning(f"[subscription] 保存失败: {e}")
