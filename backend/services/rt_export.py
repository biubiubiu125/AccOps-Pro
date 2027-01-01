"""RT 导出四格式: email_rt / email_password_2fa_rt(邮箱----密码----2FA----RT) / json / rt_only。"""
from __future__ import annotations

import json

from models.database import get_db_session
from models.orm import Account
from services.operation_log import log_operation
from services.roles import derive_role

FORMATS = ("email_rt", "email_password_2fa_rt", "json", "rt_only")


def _refresh_token(account: Account) -> str:
    try:
        cred = json.loads(account.oauth_credential_json or "{}") or {}
    except (ValueError, TypeError):
        return ""
    return cred.get("refresh_token", "") or ""


def export_rt(fmt: str, *, account_ids=None, group_id=None, role: str = "") -> dict:
    """按勾选/按组/按角色导出。无 RT 跳过并计数。"""
    if fmt not in FORMATS:
        raise ValueError(f"未知导出格式: {fmt}")
    with get_db_session() as db:
        q = db.query(Account)
        if account_ids:
            q = q.filter(Account.id.in_(account_ids))
        elif group_id:
            q = q.filter(Account.family_group_id == group_id)
        rows = q.order_by(Account.email).all()
        if role:
            from models.orm import Group
            main_ids = {g.main_account_id for g in db.query(Group).all() if g.main_account_id}
            rows = [r for r in rows if derive_role(r, is_main=r.id in main_ids) == role]
        lines, skipped = [], []
        for acc in rows:
            rt = _refresh_token(acc)
            if not rt:
                skipped.append(acc.email)
                continue
            if fmt == "email_rt":
                lines.append(f"{acc.email}----{rt}")
            elif fmt == "email_password_2fa_rt":
                lines.append(f"{acc.email}----{acc.password or ''}----{acc.totp_secret or ''}----{rt}")
            elif fmt == "rt_only":
                lines.append(rt)
            else:  # json: 一行一个完整凭证 JSON
                try:
                    cred = json.loads(acc.oauth_credential_json)
                    cred.setdefault("email", acc.email)
                    lines.append(json.dumps(cred, ensure_ascii=False))
                except (ValueError, TypeError):
                    skipped.append(acc.email)
    content = "\n".join(lines) + ("\n" if lines else "")
    ext = "json" if fmt == "json" else "txt"
    log_operation("export", group_id=group_id, success=True,
                  message=f"RT导出 {fmt}: {len(lines)} 条, 跳过无RT {len(skipped)} 条")
    return {
        "format": fmt, "content": content, "exported": len(lines),
        "skipped": len(skipped), "skipped_emails": skipped,
        "filename": f"rt-export-{fmt}.{ext}",
    }
