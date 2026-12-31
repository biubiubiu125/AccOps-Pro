"""代理配置解析 — 全局设置 (Settings 页) + 每账号 BrowserProfile 覆盖。

优先级: BrowserProfile 上的代理 > 全局代理设置 > 直连。
登录浏览器与家庭组 RPC 共用同一解析结果, 保证出口 IP 一致。
"""
from __future__ import annotations

import logging
from urllib.parse import quote

logger = logging.getLogger(__name__)


def build_proxy_url(proxy_type: str, host: str, port, username: str = "", password: str = "") -> str | None:
    """拼带认证的代理 URL, 配置不完整时返回 None。"""
    proxy_type = (proxy_type or "").strip().lower()
    host = (host or "").strip()
    if proxy_type not in ("http", "https", "socks5", "socks5h") or not host or not port:
        return None
    auth = ""
    if username:
        auth = quote(username, safe="")
        if password:
            auth += ":" + quote(password, safe="")
        auth += "@"
    return f"{proxy_type}://{auth}{host}:{int(port)}"


def get_global_proxy_url() -> str | None:
    """Settings 页的全局代理。"""
    try:
        from services import runtime_config

        return build_proxy_url(
            runtime_config.get_str("proxy_type"),
            runtime_config.get_str("proxy_host"),
            runtime_config.get_str("proxy_port") or None,
            runtime_config.get_str("proxy_username"),
            runtime_config.get_str("proxy_password"),
        )
    except Exception as e:
        logger.warning("[proxy] 读取全局代理失败: %s", e)
        return None


def get_profile_proxy_url(profile) -> str | None:
    """BrowserProfile 自带代理优先, 否则回退全局。profile 可为 ORM 对象或 None。"""
    if profile is not None and getattr(profile, "proxy_type", "") and getattr(profile, "proxy_host", ""):
        url = build_proxy_url(
            profile.proxy_type,
            profile.proxy_host,
            profile.proxy_port,
            getattr(profile, "proxy_username", "") or "",
            getattr(profile, "proxy_password", "") or "",
        )
        if url:
            return url
    return get_global_proxy_url()


def get_profile_id_proxy_url(profile_id: int | None) -> str | None:
    if not profile_id:
        return get_global_proxy_url()
    try:
        from models.database import get_db_session
        from models.orm import BrowserProfile

        with get_db_session() as db:
            profile = db.query(BrowserProfile).filter(BrowserProfile.id == profile_id).first()
            return get_profile_proxy_url(profile)
    except Exception as e:
        logger.warning("[proxy] 按 profile 查代理失败: %s", e)
        return get_global_proxy_url()


def get_account_proxy_url(account_id: int | None) -> str | None:
    if not account_id:
        return get_global_proxy_url()
    try:
        from models.database import get_db_session
        from models.orm import BrowserProfile

        with get_db_session() as db:
            profile = (
                db.query(BrowserProfile)
                .filter(BrowserProfile.account_id == account_id)
                .order_by(BrowserProfile.id)
                .first()
            )
            return get_profile_proxy_url(profile)
    except Exception as e:
        logger.warning("[proxy] 按账号查代理失败: %s", e)
        return get_global_proxy_url()
