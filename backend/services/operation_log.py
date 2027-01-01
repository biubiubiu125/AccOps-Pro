"""操作日志落库: 拉组/移除/换号/取RT/巡检/迁移/导出。失败不影响主流程。"""
from __future__ import annotations

import logging

logger = logging.getLogger(__name__)


def log_operation(action: str, *, account_id=None, account_email: str = "",
                  group_id=None, success: bool = True, message: str = "") -> None:
    try:
        from models.database import get_db_session
        from models.orm import OperationLog

        with get_db_session() as db:
            if account_id and not account_email:
                from models.orm import Account
                acc = db.get(Account, account_id)
                account_email = acc.email if acc else ""
            db.add(OperationLog(
                action=action, account_id=account_id, account_email=account_email or "",
                group_id=group_id, success=bool(success), message=(message or "")[:1000],
            ))
    except Exception as e:  # 日志表未建等情况不阻断业务
        logger.warning("[op-log] 记录失败 %s: %s", action, e)


def list_operation_logs(*, account_id=None, group_id=None, limit: int = 100) -> list[dict]:
    from models.database import get_db_session
    from models.orm import OperationLog

    with get_db_session() as db:
        q = db.query(OperationLog)
        if account_id:
            q = q.filter(OperationLog.account_id == account_id)
        if group_id:
            q = q.filter(OperationLog.group_id == group_id)
        rows = q.order_by(OperationLog.id.desc()).limit(max(1, min(limit, 500))).all()
        return [{
            "id": r.id, "action": r.action, "account_id": r.account_id,
            "account_email": r.account_email or "", "group_id": r.group_id,
            "success": bool(r.success), "message": r.message or "",
            "created_at": r.created_at.isoformat() if r.created_at else None,
        } for r in rows]
