#!/usr/bin/env python3
"""Headless one-shot terminal status summarizer for the Anytime Herdr sidebar mod.

Reads provider credentials and model config from ~/.pi/agent/models.json so the user
never maintains duplicate keys, and runs strictly outside herdr-core (zero `hc ls` pollution).
"""
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_MODELS = ["cpa/deepseek-flash", "cpa/gpt-6.2-sol"]
MODELS_PATH = os.path.expanduser("~/.pi/agent/models.json")

SYSTEM_PROMPT_CARD = (
    "你是终端状态摘要器。根据最近一段终端屏幕内容，输出一行极简中文状态短语（严格控制在10-17字左右，极度精炼）。"
    "要求：直接陈述正在做什么、最新进展/进度百分比、刚刚完成了什么、或卡在什么确认/报错；"
    "突出关键对象与数字；不要任何前缀、不要引号、不要句号、不要换行、不要寒暄。"
)

SYSTEM_PROMPT_CHAT = (
    "你是工作群里的开发 Agent 汇报助手。根据最近一段终端屏幕内容，用1到2句简短自然的中文（20-55字），"
    "像同事在群里汇报一样直接说明：刚刚完成了什么结果，或者目前卡在什么问题/需要用户确认什么。"
    "保留关键文件名、命令、错误或数字；不要任何前缀、不要引号、不要客套寒暄、不要换行。"
)

DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def is_local_url(url: str) -> bool:
    try:
        host = (urllib.parse.urlparse(url).hostname or "").lower()
        return host in ("127.0.0.1", "localhost", "::1")
    except Exception:
        return False


def urlopen_smart(req: urllib.request.Request, url: str, timeout: int = 12):
    if is_local_url(url):
        return DIRECT_OPENER.open(req, timeout=timeout)
    return urllib.request.urlopen(req, timeout=timeout)


def load_model_config(model_id: str):
    with open(MODELS_PATH, "r", encoding="utf-8") as f:
        data = json.load(f)
    providers = data.get("providers") or {}
    for prov in providers.values():
        p_base = (prov.get("baseUrl") or "").rstrip("/")
        p_key = prov.get("apiKey") or ""
        p_api = prov.get("api") or "openai-completions"
        for m in prov.get("models") or []:
            if m.get("id") == model_id:
                return {
                    "id": model_id,
                    "api": m.get("api") or p_api,
                    "baseUrl": (m.get("baseUrl") or p_base).rstrip("/"),
                    "apiKey": p_key,
                    "reasoning": bool(m.get("reasoning", False)),
                }
    for prov in providers.values():
        return {
            "id": model_id,
            "api": prov.get("api") or "openai-completions",
            "baseUrl": (prov.get("baseUrl") or "").rstrip("/"),
            "apiKey": prov.get("apiKey") or "",
            "reasoning": True,
        }
    raise RuntimeError("No provider found in ~/.pi/agent/models.json")


def clean_summary(raw: str, max_len: int = 48) -> str:
    if not raw:
        return ""
    lines = [ln.strip() for ln in raw.splitlines() if ln.strip()]
    text = lines[0] if lines else ""
    text = re.sub(r"^[\-\*•>\s\"'「『《]+", "", text)
    text = re.sub(r"[\"'」』》。.!！\s]+$", "", text)
    text = re.sub(r"^(?:摘要|状态|总结|当前|汇报)[:：]\s*", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) > max_len:
        text = text[: max_len - 1].rstrip() + "…"
    return text


def call_anthropic(cfg: dict, system_prompt: str, user_prompt: str, max_len: int) -> str:
    url = cfg["baseUrl"]
    if not url.endswith("/v1/messages"):
        url = url + ("/messages" if url.endswith("/v1") else "/v1/messages")
    # DeepSeek-Flash ignores thinking=disabled and needs a small thinking budget;
    # GPT-6.2/Claude respect thinking=disabled for 0 thinking tokens and fast replies.
    is_deepseek = "deepseek" in cfg["id"].lower()
    body = {
        "model": cfg["id"],
        "max_tokens": 512 if is_deepseek else 160,
        "system": system_prompt,
        "messages": [{"role": "user", "content": user_prompt}],
    }
    if cfg.get("reasoning"):
        body["thinking"] = (
            {"type": "enabled", "budget_tokens": 128}
            if is_deepseek
            else {"type": "disabled"}
        )
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "content-type": "application/json",
            "x-api-key": cfg["apiKey"],
            "anthropic-version": "2023-06-01",
        },
        method="POST",
    )
    with urlopen_smart(req, url, timeout=12) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    for block in payload.get("content") or []:
        if block.get("type") == "text" and block.get("text"):
            return clean_summary(block["text"], max_len)
    return ""


def call_openai(cfg: dict, system_prompt: str, user_prompt: str, max_len: int) -> str:
    url = cfg["baseUrl"]
    if not url.endswith("/chat/completions"):
        url = url + ("/chat/completions" if url.endswith("/v1") else "/v1/chat/completions")
    body = {
        "model": cfg["id"],
        "max_tokens": 256,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "content-type": "application/json",
            "authorization": f"Bearer {cfg['apiKey']}",
        },
        method="POST",
    )
    with urlopen_smart(req, url, timeout=12) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    choices = payload.get("choices") or []
    if choices:
        msg = choices[0].get("message") or {}
        return clean_summary(msg.get("content") or "", max_len)
    return ""


def summarize_with_model(model_id: str, system_prompt: str, user_prompt: str, max_len: int) -> str:
    cfg = load_model_config(model_id)
    if cfg["api"] == "anthropic-messages":
        return call_anthropic(cfg, system_prompt, user_prompt, max_len)
    return call_openai(cfg, system_prompt, user_prompt, max_len)


def main():
    primary = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else DEFAULT_MODELS[0]
    status = sys.argv[2] if len(sys.argv) > 2 else ""
    title = sys.argv[3] if len(sys.argv) > 3 else ""
    screen = sys.argv[4] if len(sys.argv) > 4 else ""
    mode = sys.argv[5] if len(sys.argv) > 5 else "card"
    if not screen.strip():
        print(json.dumps({"summary": ""}, ensure_ascii=False))
        return

    is_chat = mode == "chat"
    system_prompt = SYSTEM_PROMPT_CHAT if is_chat else SYSTEM_PROMPT_CARD
    max_len = 110 if is_chat else 48
    candidates = [primary] + [m for m in DEFAULT_MODELS if m != primary]
    user_prompt = f"窗口：{title}\n状态：{status}\n最近屏幕：\n{screen}"
    last_err = ""
    for model_id in candidates:
        try:
            summary = summarize_with_model(model_id, system_prompt, user_prompt, max_len)
            if summary:
                print(json.dumps({"summary": summary, "model": model_id}, ensure_ascii=False))
                return
        except urllib.error.HTTPError as e:
            last_err = f"{model_id}: HTTP {e.code}"
            if e.code in (402, 429, 500, 502, 503, 504):
                continue
            break
        except Exception as e:
            last_err = f"{model_id}: {e}"
            continue
    print(json.dumps({"summary": "", "error": last_err}, ensure_ascii=False))
    sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"summary": "", "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)
