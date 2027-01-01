"""YesCaptcha 打码: Google 登录的图形验证码 (图片文字 / reCAPTCHA v2)。

clientKey 在设置页填写 (runtime_config: yescaptcha_key), 未配置则跳过。
"""
from __future__ import annotations

import logging
import time

import httpx

from services.page_wait import safe_click, safe_ele, safe_input, safe_url, wait_page_stable
from services.runtime_config import get_str

logger = logging.getLogger(__name__)
API = "https://api.yescaptcha.com"


def _client_key() -> str:
    return (get_str("yescaptcha_key") or "").strip()


def _create_task(task: dict) -> dict | None:
    key = _client_key()
    if not key:
        return None
    try:
        with httpx.Client(timeout=30.0) as client:
            resp = client.post(f"{API}/createTask", json={"clientKey": key, "task": task})
            data = resp.json()
    except Exception as e:
        logger.warning(f"[captcha] createTask 异常: {e}")
        return None
    if data.get("errorId"):
        logger.warning(f"[captcha] createTask 失败: {data.get('errorCode')} {data.get('errorDescription')}")
        return None
    if data.get("status") == "ready":
        return data.get("solution") or {}
    task_id = data.get("taskId")
    if not task_id:
        return None
    for _ in range(24):  # 每 5 秒轮询, 最多 2 分钟
        time.sleep(5)
        try:
            with httpx.Client(timeout=30.0) as client:
                resp = client.post(f"{API}/getTaskResult", json={"clientKey": key, "taskId": task_id})
                data = resp.json()
        except Exception as e:
            logger.warning(f"[captcha] getTaskResult 异常: {e}")
            continue
        if data.get("errorId"):
            logger.warning(f"[captcha] 任务失败: {data.get('errorCode')}")
            return None
        if data.get("status") == "ready":
            return data.get("solution") or {}
    logger.warning("[captcha] 任务超时")
    return None


def solve_captcha_if_present(page) -> bool:
    """页面上有图形验证码则打码并提交。返回 True 表示已处理 (不保证通过)。"""
    if not _client_key():
        return False
    # 同一页面最多尝试 2 次打码, 防挑战循环反复截图
    try:
        tried = getattr(page, "_captcha_tried", 0)
        if tried >= 2:
            return False
        page._captcha_tried = tried + 1
    except Exception:
        pass
    # 快速通道: 页面文字没有验证码提示就直接返回, 避免每步扫一遍选择器超时
    try:
        body_ele = page.ele("tag:body", timeout=2)
        text = (body_ele.text if body_ele else "").lower()
        if "captcha" not in text and "type the text" not in text and "i'm not a robot" not in text:
            return False
    except Exception:
        pass
    info = None
    img_ele = None
    for sel in ("#captchaimg", 'img[src*="captcha"]', 'img[src*="Captcha"]', '[id*="captcha"] img', "canvas"):
        try:
            candidates = page.eles(sel, timeout=1)
        except Exception:
            candidates = []
        for cand in candidates or []:
            try:
                w, h = cand.rect.size
                if w > 20 and h > 10:
                    img_ele = cand
                    break
            except Exception:
                continue
        if img_ele:
            break
    if img_ele:
        body = ""
        try:
            loc = img_ele.rect.location
            size = img_ele.rect.size
            shot = page.run_cdp(
                "Page.captureScreenshot",
                format="png",
                clip={"x": loc[0], "y": loc[1], "width": size[0], "height": size[1], "scale": 2},
                captureBeyondViewport=True,
            )
            body = (shot or {}).get("data", "")
        except Exception as e:
            logger.warning(f"[captcha] 验证码截图失败: {e!r}")
        if not body:
            # 兜底: 按图片地址带浏览器 cookies 经代理下载
            try:
                import base64
                from urllib.parse import urljoin
                src = urljoin(safe_url(page), img_ele.attr("src") or "")
                cookies = {}
                try:
                    for c in page.cookies() or []:
                        if isinstance(c, dict) and c.get("name"):
                            cookies[c["name"]] = c.get("value", "")
                except Exception:
                    pass
                from services.proxy_config import get_global_proxy_url
                with httpx.Client(proxy=get_global_proxy_url(), cookies=cookies, timeout=20.0, follow_redirects=True) as client:
                    resp = client.get(src, headers={"Referer": safe_url(page)})
                    if resp.status_code == 200 and resp.content:
                        body = base64.b64encode(resp.content).decode()
            except Exception as e:
                logger.warning(f"[captcha] 验证码下载失败: {e!r}")
        info = {"type": "image", "body": body}
    else:
        rc = safe_ele(page, ".g-recaptcha", timeout=1)
        sitekey = ""
        if rc:
            try:
                sitekey = rc.attr("data-sitekey") or ""
            except Exception:
                pass
        if not sitekey:
            ifr = safe_ele(page, 'iframe[src*="recaptcha/api2/anchor"]', timeout=1)
            if ifr:
                try:
                    import re
                    m = re.search(r"[?&]k=([^&]+)", ifr.attr("src") or "")
                    if m:
                        from urllib.parse import unquote
                        sitekey = unquote(m.group(1))
                except Exception:
                    pass
        if sitekey:
            info = {"type": "recaptcha", "sitekey": sitekey}
    if not info:
        # 兜底: 找验证码输入框, 截它上方区域 (验证码图通常在输入框上方)
        try:
            cap_input = None
            for sel in ('input[name="ca"]', '#ca', 'input[aria-label*="Type the text" i]', 'input[placeholder*="Type the text" i]'):
                try:
                    cands = page.eles(sel, timeout=1) or []
                except Exception:
                    cands = []
                for cand in cands:
                    try:
                        w, h = cand.rect.size
                        if w > 20 and h > 5:
                            cap_input = cand
                            break
                    except Exception:
                        continue
                if cap_input:
                    break
            if cap_input:
                import base64
                loc = cap_input.rect.location
                size = cap_input.rect.size
                clip = {"x": max(0, loc[0] - 10), "y": max(0, loc[1] - 110),
                        "width": size[0] + 20, "height": 100, "scale": 2}
                shot = page.run_cdp("Page.captureScreenshot", format="png", clip=clip, captureBeyondViewport=True)
                body = (shot or {}).get("data") if isinstance(shot, dict) else None
                if body:
                    logger.warning("[captcha] 输入框上方区域截图送打码")
                    solution = _create_task({"type": "ImageToTextTaskOcrBase", "body": body})
                    text = (solution or {}).get("text", "").strip()
                    if text:
                        safe_input(cap_input, text, page=page)
                        nxt = safe_ele(page, "text=Next", timeout=2) or safe_ele(page, "text=下一步", timeout=1)
                        if nxt:
                            safe_click(nxt, page=page)
                        wait_page_stable(page, timeout=8)
                        return True
        except Exception as e:
            logger.warning(f"[captcha] 区域截图打码失败: {e!r}")
        # 页面文字提到 captcha 但没找到元素时, 记录页面结构方便定位
        try:
            body = page.ele("tag:body", timeout=2)
            text = (body.text if body else "").lower()
            if "captcha" in text or "type the text" in text:
                import re
                html = page.html or ""
                imgs = re.findall(r'<img[^>]+src="([^"]{0,120})"', html)[:8]
                iframes = re.findall(r'<iframe[^>]+src="([^"]{0,120})"', html)[:5]
                raw = body.text if body else ""
                low = raw.lower()
                idx = low.find("captcha")
                if idx < 0:
                    idx = low.find("type the text")
                snippet = raw[max(0, idx - 120): idx + 200].replace("\n", " | ") if idx >= 0 else raw[:200]
                logger.warning(f"[captcha] 有验证码文字但无元素 url={safe_url(page)[:80]} text={snippet!r} imgs={imgs} iframes={iframes}")
        except Exception:
            pass
        return False
    logger.warning(f"[captcha] 检测到 {info.get('type')} 验证码")

    if info.get("type") == "image" and info.get("body"):
        logger.warning("[captcha] 检测到图片验证码, 送打码")
        sol = _create_task({"type": "ImageToTextTaskOcrBase", "body": info["body"]})
        text = (sol or {}).get("text", "").strip()
        if not text:
            logger.warning("[captcha] 图片验证码打码无结果")
            return False
        logger.warning(f"[captcha] 图片验证码识别成功, 长度={len(text)}, 填入并提交")
        inp = (
            safe_ele(page, "#ca", timeout=3)
            or safe_ele(page, 'input[name="ca"]', timeout=2)
            or safe_ele(page, 'input[aria-label*="captcha" i]', timeout=2)
            or safe_ele(page, 'input[type="text"]', timeout=2)
        )
        if not inp:
            logger.warning("[captcha] 找不到验证码输入框")
            return False
        safe_input(inp, text, page=page)
        time.sleep(0.5)
        btn = safe_ele(page, "text:Next", timeout=3) or safe_ele(page, "text:下一步", timeout=2)
        if btn:
            safe_click(btn, page=page)
        wait_page_stable(page, timeout=10)
        return True

    if info.get("type") == "recaptcha" and info.get("sitekey"):
        logger.warning("[captcha] 检测到 reCAPTCHA, 送打码")
        sol = _create_task({
            "type": "NoCaptchaTaskProxyless",
            "websiteURL": safe_url(page),
            "websiteKey": info["sitekey"],
        })
        token = (sol or {}).get("gRecaptchaResponse", "")
        if not token:
            logger.warning("[captcha] reCAPTCHA 打码无 token")
            return False
        logger.warning("[captcha] reCAPTCHA 打码成功, 注入 token")
        try:
            page.run_js(
                """
                const t = document.querySelector('#g-recaptcha-response, textarea[name="g-recaptcha-response"]');
                if (t) { t.value = arguments[0]; t.dispatchEvent(new Event('input', {bubbles:true})); }
                try {
                  const cfg = window.___grecaptcha_cfg;
                  if (cfg && cfg.clients) {
                    for (const id in cfg.clients) {
                      const walk = (o, d) => {
                        if (!o || d > 4) return;
                        for (const k in o) {
                          if (k === 'callback' && typeof o[k] === 'function') o[k](arguments[0]);
                          else if (typeof o[k] === 'object') walk(o[k], d + 1);
                        }
                      };
                      walk(cfg.clients[id], 0);
                    }
                  }
                } catch (e) {}
                """,
                token,
            )
        except Exception as e:
            logger.warning(f"[captcha] token 注入异常: {e}")
            return False
        time.sleep(1)
        btn = safe_ele(page, "text:Next", timeout=3) or safe_ele(page, "text:下一步", timeout=2)
        if btn:
            safe_click(btn, page=page)
        wait_page_stable(page, timeout=10)
        return True

    return False
