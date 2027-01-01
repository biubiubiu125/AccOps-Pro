"""Antigravity(反重力)检测: 用 RT 查等级/额度/状态, 纯 HTTP 走全局代理。

状态五档: ok / quota_full / need_validation / banned / rt_invalid, 拿不准=error。
need_validation(403 带 validation_url, 年龄/身份验证等可恢复) 绝不标 banned。
"""
from __future__ import annotations

import asyncio
import json
import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime

import httpx

from core.constants import FAMILY_HTTP_TIMEOUT
from models.database import get_db_session
from models.orm import Account
from services.operation_log import log_operation
from services.proxy_config import get_global_proxy_url

logger = logging.getLogger(__name__)

_BANNED_HINTS = (
    "permission denied", "suspended", "disabled", "terminated", "banned",
    "violation", "violates", "terms of service", "停用", "封禁", "违反",
)


def _refresh_token(cred_json: str) -> str:
    try:
        cred = json.loads(cred_json or "{}") or {}
    except (ValueError, TypeError):
        return ""
    return cred.get("refresh_token", "") or ""


def _map_tier(raw: str) -> str:
    low = (raw or "").lower()
    if "ultra" in low:
        return "ultra"
    if "pro" in low:
        return "pro"
    if "free" in low or "legacy" in low or "standard" in low:
        return "free"
    return raw or ""


def _parse_tier(data: dict) -> str:
    for key in ("currentTier", "tier", "subscriptionTier"):
        v = data.get(key)
        if isinstance(v, dict):
            raw = v.get("id") or v.get("name") or ""
        elif isinstance(v, str):
            raw = v
        else:
            raw = ""
        if raw:
            return _map_tier(raw)
    for tier in data.get("allowedTiers") or []:
        if isinstance(tier, dict) and tier.get("isDefault"):
            return _map_tier(tier.get("id") or tier.get("name") or "")
    tiers = [t for t in (data.get("allowedTiers") or []) if isinstance(t, dict)]
    if tiers:
        return _map_tier(tiers[0].get("id") or tiers[0].get("name") or "")
    return ""


def _classify_error(status_code: int, text: str) -> tuple[str, str, str]:
    """返回 (status, validation_url, error摘要)。"""
    from services.oauth_support import extract_validation_url
    if status_code == 429:
        return "quota_full", "", "HTTP 429 额度用完"
    if status_code == 403:
        url = extract_validation_url(text)
        if url:
            return "need_validation", url, "需要账号验证"
        low = text.lower()
        if any(h in low for h in _BANNED_HINTS):
            return "banned", "", f"HTTP 403: {text[:300]}"
        return "error", "", f"HTTP 403: {text[:300]}"
    return "error", "", f"HTTP {status_code}: {text[:300]}"


def _check_one_sync(account_id: int) -> dict:
    from services.oauth_support import (
        API_ENDPOINT, API_VERSION, CLIENT_ID, CLIENT_SECRET, TOKEN_ENDPOINT,
        _build_api_headers,
    )
    with get_db_session() as db:
        acc = db.get(Account, account_id)
        if not acc:
            return {"id": account_id, "email": "", "ag_status": "error", "error": "账号不存在"}
        email, cred_json = acc.email, acc.oauth_credential_json or ""
    result = {"id": account_id, "email": email, "ag_status": "error", "ag_tier": "",
              "ag_quota_min": None, "detail": {}, "validation_url": "", "error": ""}
    rt = _refresh_token(cred_json)
    if not rt:
        result.update(ag_status="rt_invalid", error="无 RT")
        return _save(result)
    proxy = get_global_proxy_url()
    try:
        resp = httpx.post(TOKEN_ENDPOINT, data={
            "client_id": CLIENT_ID, "client_secret": CLIENT_SECRET,
            "refresh_token": rt, "grant_type": "refresh_token",
        }, headers={"Content-Type": "application/x-www-form-urlencoded"},
            timeout=FAMILY_HTTP_TIMEOUT, proxy=proxy)
    except Exception as e:
        result["error"] = f"换 token 异常: {e}"
        return _save(result)
    if resp.status_code != 200:
        result.update(ag_status="rt_invalid", error=f"RT 失效: HTTP {resp.status_code} {resp.text[:200]}")
        return _save(result)
    access_token = resp.json().get("access_token", "")
    headers = _build_api_headers(access_token)
    project_id = ""
    try:
        cred = json.loads(cred_json or "{}") or {}
        project_id = cred.get("project_id") or cred.get("projectId") or ""
    except (ValueError, TypeError):
        pass
    # loadCodeAssist: tier + project
    try:
        resp = httpx.post(f"{API_ENDPOINT}/{API_VERSION}:loadCodeAssist",
                          json={"metadata": {"ideType": "ANTIGRAVITY",
                                             "platform": "PLATFORM_UNSPECIFIED",
                                             "pluginType": "GEMINI"}},
                          headers=headers, timeout=FAMILY_HTTP_TIMEOUT, proxy=proxy)
    except Exception as e:
        result["error"] = f"loadCodeAssist 异常: {e}"
        return _save(result)
    if resp.status_code != 200:
        status, vurl, err = _classify_error(resp.status_code, resp.text)
        result.update(ag_status=status, validation_url=vurl, error=err)
        return _save(result)
    data = resp.json()
    result["ag_tier"] = _parse_tier(data)
    result["detail"]["loadCodeAssist"] = {
        "allowedTiers": data.get("allowedTiers"), "currentTier": data.get("currentTier")}
    proj = data.get("cloudaicompanionProject")
    if isinstance(proj, str) and proj.strip():
        project_id = proj.strip()
    elif isinstance(proj, dict) and proj.get("id"):
        project_id = proj["id"]
    result["ag_status"] = "ok"
    # fetchAvailableModels: 额度明细, 失败不影响主状态
    try:
        resp = httpx.post(f"{API_ENDPOINT}/{API_VERSION}:fetchAvailableModels",
                          json={"project": project_id},
                          headers=headers, timeout=FAMILY_HTTP_TIMEOUT, proxy=proxy)
        if resp.status_code == 200:
            models = resp.json().get("models") or {}
            detail, fractions = {}, []
            items = models.items() if isinstance(models, dict) else (
                (m.get("id") or m.get("name") or str(i), m) for i, m in enumerate(models))
            for name, m in items:
                if not isinstance(m, dict):
                    continue
                qi = m.get("quotaInfo") or {}
                frac = qi.get("remainingFraction")
                detail[name] = {"remainingFraction": frac, "resetTime": qi.get("resetTime")}
                if isinstance(frac, (int, float)):
                    fractions.append(float(frac))
            result["detail"]["models"] = detail
            if fractions:
                result["ag_quota_min"] = min(fractions)
                if min(fractions) <= 0:
                    result["ag_status"] = "quota_full"
        elif resp.status_code in (403, 429):
            status, vurl, err = _classify_error(resp.status_code, resp.text)
            if status in ("need_validation", "banned", "quota_full"):
                result.update(ag_status=status, validation_url=vurl, error=err)
            else:
                result["error"] = f"fetchAvailableModels {err}"
        else:
            result["error"] = f"fetchAvailableModels HTTP {resp.status_code}: {resp.text[:200]}"
    except Exception as e:
        result["error"] = f"fetchAvailableModels 异常: {e}"
    return _save(result)


def _save(result: dict) -> dict:
    with get_db_session() as db:
        acc = db.get(Account, result["id"])
        if acc:
            acc.ag_status = result["ag_status"]
            if result.get("ag_tier"):
                acc.ag_tier = result["ag_tier"]
            acc.ag_quota_min = result.get("ag_quota_min")
            acc.ag_detail = json.dumps(result.get("detail") or {}, ensure_ascii=False)
            acc.ag_validation_url = result.get("validation_url", "")
            acc.ag_error = (result.get("error") or "")[:500]
            acc.ag_checked_at = datetime.now(UTC)
            acc.updated_at = datetime.now(UTC)
    log_operation("antigravity_check", account_id=result["id"],
                  account_email=result.get("email", ""),
                  success=(result["ag_status"] == "ok"),
                  message=f"反重力检测: {result['ag_status']} {result.get('ag_tier','')} {result.get('error','')}".strip())
    return result


async def run_antigravity_check(account_ids: list[int] | None = None,
                                role: str = "") -> dict:
    """检测指定账号; 不传则全部有 RT 账号 (可按 role 过滤)。"""
    with get_db_session() as db:
        q = db.query(Account).filter(Account.oauth_credential_json.isnot(None),
                                     Account.oauth_credential_json != "")
        if account_ids:
            q = q.filter(Account.id.in_(account_ids))
        rows = q.all()
        if role:
            from models.orm import Group
            from services.roles import derive_role
            main_ids = {g.main_account_id for g in db.query(Group).all() if g.main_account_id}
            rows = [r for r in rows if derive_role(r, is_main=r.id in main_ids) == role]
        ids = [r.id for r in rows if _refresh_token(r.oauth_credential_json or "")]
    loop = asyncio.get_running_loop()
    with ThreadPoolExecutor(max_workers=15) as pool:
        results = list(await asyncio.gather(
            *[loop.run_in_executor(pool, _check_one_sync, aid) for aid in ids]))
    counts = {s: sum(1 for r in results if r["ag_status"] == s)
              for s in ("ok", "quota_full", "need_validation", "banned", "rt_invalid", "error")}
    return {"total": len(results), **counts, "results": results}
