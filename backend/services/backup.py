"""数据库每日备份: pg_dump 到 backend/backups/, 保留 7 天。

无 pg_dump / 非 PostgreSQL / 失败时降级跳过并记日志, 绝不阻断服务启动。
"""
from __future__ import annotations

import asyncio
import logging
import os
import shutil
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import urlparse

logger = logging.getLogger(__name__)

BACKUP_DIR = Path(__file__).resolve().parent.parent / "backups"
KEEP_DAYS = 7


def _today_file() -> Path:
    return BACKUP_DIR / f"accops-{datetime.now(UTC).strftime('%Y%m%d')}.sql"


def run_daily_backup() -> dict:
    """今天没备份过才跑; 返回结果 dict。同步阻塞, 放 executor。"""
    try:
        BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        target = _today_file()
        if target.exists() and target.stat().st_size > 0:
            _prune()
            return {"ok": True, "skipped": True, "file": str(target)}
        pg_dump = shutil.which("pg_dump")
        if not pg_dump:
            logger.warning("[backup] 未找到 pg_dump, 跳过每日备份")
            return {"ok": False, "skipped": True, "error": "pg_dump 不存在"}
        import config
        url = urlparse(config.DATABASE_URL)
        if not url.scheme.startswith("postgres"):
            logger.warning("[backup] 非 PostgreSQL 数据库, 跳过备份")
            return {"ok": False, "skipped": True, "error": "非 PostgreSQL"}
        env = dict(os.environ)
        if url.password:
            env["PGPASSWORD"] = url.password
        cmd = [pg_dump, "-h", url.hostname or "127.0.0.1", "-p", str(url.port or 5432),
               "-U", url.username or "postgres", "-d", (url.path or "/").lstrip("/"),
               "--no-owner", "-f", str(target)]
        proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=600)
        if proc.returncode != 0:
            logger.warning("[backup] pg_dump 失败: %s", (proc.stderr or "")[:500])
            target.unlink(missing_ok=True)
            return {"ok": False, "error": (proc.stderr or "pg_dump 失败")[:300]}
        _prune()
        logger.info("[backup] 每日备份完成: %s (%d bytes)", target, target.stat().st_size)
        return {"ok": True, "file": str(target), "size": target.stat().st_size}
    except Exception as e:
        logger.warning("[backup] 备份异常, 跳过: %s", e)
        return {"ok": False, "error": str(e)[:300]}


def _prune() -> None:
    cutoff = datetime.now(UTC) - timedelta(days=KEEP_DAYS)
    for f in BACKUP_DIR.glob("accops-*.sql"):
        try:
            if datetime.fromtimestamp(f.stat().st_mtime, UTC) < cutoff:
                f.unlink()
        except OSError:
            pass


async def backup_loop() -> None:
    """后台任务: 启动先查一次, 之后每小时检查 (跨天自动补备份)。"""
    while True:
        try:
            await asyncio.get_running_loop().run_in_executor(None, run_daily_backup)
        except Exception as e:
            logger.warning("[backup] 循环异常: %s", e)
        await asyncio.sleep(3600)
