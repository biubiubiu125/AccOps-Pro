"""账号角色推导: mother(母号) / white(白号) / member(成员号) / ''(未分类)。"""
from __future__ import annotations

ROLES = ("mother", "white", "member", "")
ROLE_LABELS = {"mother": "母号", "white": "白号", "member": "成员号", "": "未分类"}
PAID_TIERS = ("pro", "ultra_5x", "ultra_20x")


def derive_role(account, *, is_main: bool = False) -> str:
    """自动推导角色。手动标 (role_manual) 优先。"""
    if getattr(account, "role_manual", False) and (getattr(account, "role", "") or "") in ROLES:
        return account.role or ""
    tier = getattr(account, "subscription_tier", "") or ""
    source = getattr(account, "subscription_source", "") or ""
    status = getattr(account, "subscription_status", "") or ""
    # 自有付费订阅 -> 母号 (旧数据无 tier/source 时, ultra 且是主号或不在组内按自有处理)
    if source == "own" and tier in PAID_TIERS:
        return "mother"
    if status in ("ultra", "pro") and source != "shared" and (is_main or not account.family_group_id):
        return "mother"
    if is_main:
        return "mother"
    if account.family_group_id:
        return "member"
    # 有登录/导入记录的干净号默认白号; 完全无状态的新号也算白号库存
    return "white"


def refresh_role(account, *, is_main: bool = False) -> str:
    """把推导结果写回 account.role (手动标不覆盖)。返回最终角色。"""
    role = derive_role(account, is_main=is_main)
    if not getattr(account, "role_manual", False):
        account.role = role
    return account.role or role
