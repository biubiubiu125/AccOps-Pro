"""应用工厂 - FastAPI 应用 (RPC 版)"""
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

import config
from models.database import run_migrations
from routers import accounts, auth, automation, automation_ws, browser, cliproxy, dashboard, groups, settings, sms, tags


@asynccontextmanager
async def lifespan(app: FastAPI):
    run_migrations()
    import asyncio

    from services.backup import backup_loop
    tasks = [asyncio.create_task(backup_loop())]

    async def _health_loop():
        # 定期巡检开关 (默认关): 每 6 小时查一次开关, 开着才巡检成员
        while True:
            await asyncio.sleep(6 * 3600)
            try:
                from services.runtime_config import get_bool
                if get_bool("health_auto_enabled"):
                    from services.health import run_health_check
                    await run_health_check()
            except Exception:
                pass

    tasks.append(asyncio.create_task(_health_loop()))
    yield
    for t in tasks:
        t.cancel()
    from services.browser import browser_manager
    await browser_manager.stop_all()


def create_app() -> FastAPI:
    app = FastAPI(title="谷歌账号管理器 (RPC)", version="0.5.0", lifespan=lifespan)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=config.CORS_ORIGINS,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["Content-Disposition"],
    )

    app.include_router(auth.router,       prefix="/api/v1")
    app.include_router(dashboard.router,  prefix="/api/v1")
    app.include_router(accounts.router,   prefix="/api/v1")
    app.include_router(groups.router,     prefix="/api/v1")
    app.include_router(browser.router,   prefix="/api/v1")
    app.include_router(automation.router, prefix="/api/v1")
    app.include_router(automation_ws.ws_router, prefix="/api/v1")
    app.include_router(settings.router,   prefix="/api/v1")
    app.include_router(sms.router,        prefix="/api/v1")
    app.include_router(tags.router,       prefix="/api/v1")
    app.include_router(cliproxy.router,  prefix="/api/v1")

    return app


app = create_app()
