"""智谱 GLM 聊天客户端 - 后端服务

提供:
- /api/chat    聊天补全代理(流式 SSE 透传), 并按官方定价做本地用量统计
- /api/asr     语音识别代理 (GLM-ASR-2512)
- /api/tts     语音合成代理 (GLM-TTS)
- /api/balance 套餐配额查询(官方监控接口) + 本地用量统计
- /            前端页面
"""
import json
import time
from datetime import date, datetime, timedelta
from pathlib import Path

import httpx
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

BASE = "https://open.bigmodel.cn/api"
CHAT_URL = f"{BASE}/paas/v4/chat/completions"
ASR_URL = f"{BASE}/paas/v4/audio/transcriptions"
TTS_URL = f"{BASE}/paas/v4/audio/speech"
QUOTA_URL = f"{BASE}/monitor/usage/quota/limit"

DATA_DIR = Path(__file__).parent / "data"
USAGE_FILE = DATA_DIR / "usage.json"
DATA_DIR.mkdir(exist_ok=True)

# 官方定价 元/百万tokens (输入, 输出), 来源 docs.bigmodel.cn/cn/guide/start/pricing
PRICES = {
    "glm-5.4": (8, 28),
    "glm-5.3": (8, 28),
    "glm-5.3-flash": (0.8, 2.8),
    "glm-5.3-flashx": (2, 7),
    "glm-5.3-flashx-legal": (2, 7),
    "glm-5.2": (8, 28),
    "glm-5.1": (8, 28),
    "glm-5-turbo": (7, 26),
    "glm-5": (6, 22),
    "glm-4.7": (4, 16),
    "glm-4.7-flashx": (0.5, 3),
    "glm-4.5-air": (0.8, 6),
    "glm-4.6v": (2, 6),
    "glm-4.6v-flashx": (0.3, 3),
    "glm-4.5v": (4, 12),
    "glm-5v-turbo": (7, 26),
    "glm-4.1v-thinking-flashx": (2, 2),
    "glm-4-plus": (5, 5),
    "glm-4-air-250414": (0.5, 0.5),
    "glm-4-long": (1, 1),
    "glm-ocr": (0.2, 0.2),
    # 免费模型
    "glm-4.7-flash": (0, 0),
    "glm-4.5-flash": (0, 0),
    "glm-4-flash-250414": (0, 0),
    "glm-z1-flash": (0, 0),
    "glm-4.6v-flash": (0, 0),
    "glm-4.1v-thinking-flash": (0, 0),
    "glm-4v-flash": (0, 0),
}

TIMEOUT = httpx.Timeout(connect=15, read=300, write=60, pool=15)

app = FastAPI(title="GLM Chat")


# ---------- 本地用量统计 ----------

def _load_usage() -> dict:
    if USAGE_FILE.exists():
        try:
            return json.loads(USAGE_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}


def _save_usage(data: dict) -> None:
    USAGE_FILE.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def record_usage(model: str, prompt_tokens: int, completion_tokens: int) -> None:
    if not model or (prompt_tokens == 0 and completion_tokens == 0):
        return
    pin, pout = PRICES.get(model, (0, 0))
    cost = (prompt_tokens * pin + completion_tokens * pout) / 1e6
    data = _load_usage()
    today = str(date.today())
    day = data.setdefault(today, {})
    m = day.setdefault(model, {"calls": 0, "pt": 0, "ct": 0, "cost": 0.0})
    m["calls"] += 1
    m["pt"] += prompt_tokens
    m["ct"] += completion_tokens
    m["cost"] = round(m["cost"] + cost, 6)
    _save_usage(data)


def usage_stats() -> dict:
    data = _load_usage()
    today = str(date.today())
    week_start = str(date.today() - timedelta(days=6))
    out = {"today": {}, "week": {}}
    for day, models in data.items():
        bucket = out["today"] if day == today else (out["week"] if day >= week_start else None)
        if bucket is None:
            continue
        for model, m in models.items():
            b = bucket.setdefault(model, {"calls": 0, "pt": 0, "ct": 0, "cost": 0.0})
            b["calls"] += m["calls"]
            b["pt"] += m["pt"]
            b["ct"] += m["ct"]
            b["cost"] = round(b["cost"] + m["cost"], 6)
    for bucket in out.values():
        items = [v for k, v in bucket.items() if k not in ("total_cost", "total_calls")]
        bucket["total_cost"] = round(sum(v["cost"] for v in items), 6)
        bucket["total_calls"] = sum(v["calls"] for v in items)
    return out


def err(status: int, message: str, code: str = "error") -> HTTPException:
    return HTTPException(status_code=status, detail={"error": {"code": code, "message": message}})


@app.get("/")
async def index():
    return FileResponse(Path(__file__).parent / "public" / "index.html")


@app.post("/api/chat")
async def chat(request: Request):
    body = await request.json()
    api_key = (body.get("api_key") or "").strip()
    model = (body.get("model") or "").strip()
    messages = body.get("messages") or []
    if not api_key:
        raise err(400, "请先在右上角填写智谱 API Key")
    if not model or not messages:
        raise err(400, "缺少 model 或 messages")

    payload = {
        "model": model,
        "messages": messages,
        "stream": True,
        "stream_options": {"chunk_include_usage": True},
    }
    if body.get("temperature") is not None:
        payload["temperature"] = body["temperature"]
    if body.get("max_tokens"):
        payload["max_tokens"] = body["max_tokens"]

    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
    client = httpx.AsyncClient(timeout=TIMEOUT)

    async def gen():
        usage = None
        first_err = None
        try:
            async with client.stream("POST", CHAT_URL, json=payload, headers=headers) as resp:
                if resp.status_code != 200:
                    raw = await resp.aread()
                    try:
                        detail = json.loads(raw)
                        msg = detail.get("error", {}).get("message") or str(detail)[:300]
                    except Exception:
                        msg = raw.decode("utf-8", "ignore")[:300]
                    yield f"data: {json.dumps({'upstream_error': True, 'message': msg}, ensure_ascii=False)}\n\n"
                    yield "data: [DONE]\n\n"
                    return
                buf = b""
                async for chunk in resp.aiter_bytes():
                    buf += chunk
                    while b"\n" in buf:
                        line, buf = buf.split(b"\n", 1)
                        line = line.decode("utf-8", "ignore").strip()
                        if not line or line.startswith(":"):
                            continue
                        if line.startswith("data:"):
                            data = line[5:].strip()
                            if data == "[DONE]":
                                yield line + "\n\n"
                                continue
                            try:
                                obj = json.loads(data)
                                if obj.get("usage"):
                                    usage = obj["usage"]
                            except Exception:
                                pass
                        yield line + "\n\n"
        except httpx.HTTPError as e:
            first_err = f"网络错误: {e}"
            yield f"data: {json.dumps({'upstream_error': True, 'message': first_err}, ensure_ascii=False)}\n\n"
            yield "data: [DONE]\n\n"
        finally:
            await client.aclose()
            if usage:
                record_usage(
                    model,
                    usage.get("prompt_tokens", 0),
                    usage.get("completion_tokens", 0),
                )

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/asr")
async def asr(api_key: str = Form(...), file: UploadFile = File(...)):
    content = await file.read()
    if len(content) > 25 * 1024 * 1024:
        raise err(400, "音频文件超过 25MB 限制")
    files = {"file": (file.filename or "audio.wav", content, file.content_type or "audio/wav")}
    data = {"model": "glm-asr-2512", "stream": "false"}
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT) as client:
            resp = await client.post(
                ASR_URL,
                headers={"Authorization": f"Bearer {api_key.strip()}"},
                files=files,
                data=data,
            )
    except httpx.HTTPError as e:
        raise err(502, f"语音识别请求失败: {e}")
    try:
        obj = resp.json()
    except Exception:
        raise err(502, f"语音识别返回异常: {resp.text[:200]}")
    if resp.status_code != 200 or "error" in obj:
        msg = obj.get("error", {}).get("message") or str(obj)[:300]
        raise err(resp.status_code if resp.status_code != 200 else 502, f"语音识别失败: {msg}")
    return {"text": obj.get("text", "")}


@app.post("/api/tts")
async def tts(request: Request):
    body = await request.json()
    api_key = (body.get("api_key") or "").strip()
    text = (body.get("text") or "").strip()
    if not api_key:
        raise err(400, "请先填写 API Key")
    if not text:
        raise err(400, "没有可朗读的文本")
    payload = {
        "model": "glm-tts",
        "input": text[:1024],
        "voice": body.get("voice") or "tongtong",
        "response_format": "wav",
        "speed": body.get("speed") or 1.0,
    }
    if payload.get("speed"):
        payload["speed"] = max(0.5, min(2.0, float(payload["speed"])))
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT) as client:
            resp = await client.post(
                TTS_URL, json=payload, headers={"Authorization": f"Bearer {api_key}"}
            )
    except httpx.HTTPError as e:
        raise err(502, f"语音合成请求失败: {e}")
    if resp.status_code != 200 or resp.headers.get("content-type", "").startswith("application/json"):
        try:
            obj = resp.json()
            msg = obj.get("error", {}).get("message") or str(obj)[:300]
        except Exception:
            msg = resp.text[:200]
        raise err(502, f"语音合成失败: {msg}")
    return Response(content=resp.content, media_type="audio/wav")


@app.post("/api/balance")
async def balance(request: Request):
    body = await request.json()
    api_key = (body.get("api_key") or "").strip()
    if not api_key:
        raise err(400, "请先填写 API Key")

    quota = None
    quota_error = None
    async with httpx.AsyncClient(timeout=httpx.Timeout(connect=15, read=30, write=15, pool=15)) as client:
        # 该监控接口兼容 Bearer 与裸 key 两种方式, 逐一尝试
        for auth in (f"Bearer {api_key}", api_key):
            try:
                resp = await client.get(QUOTA_URL, headers={"Authorization": auth})
            except httpx.HTTPError as e:
                quota_error = f"网络错误: {e}"
                break
            try:
                obj = resp.json()
            except Exception:
                quota_error = f"返回异常({resp.status_code}): {resp.text[:200]}"
                break
            if obj.get("success"):
                quota = obj
                break
            if obj.get("code") == 401:
                quota_error = obj.get("msg") or "API Key 无效"
                continue
            quota_error = obj.get("msg") or f"查询失败({resp.status_code})"
            # 401 才换方式重试, 其他错误直接返回
            break

    return {"quota": quota, "quota_error": quota_error, "local": usage_stats(), "time": datetime.now().strftime("%H:%M:%S")}


app.mount("/static", StaticFiles(directory=Path(__file__).parent / "public"), name="static")

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=8848)
