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
    "你是工作群里的开发 Agent 汇报助手。根据最近一段终端屏幕内容，严格按单行格式输出：[ACTION] 汇报正文 或 [FYI] 汇报正文\n"
    "1. 分类规则（宁可保守，绝不误判）：\n"
    "- 仅当状态为 done，且任务已干净彻底收尾、无任何报错/警告、无待确认选项、无提问、无待审方案、无后续待拍板事项（如纯查询已完整答完、构建/测试/安装/推送全部成功收尾）时，才输出 [FYI]。\n"
    "- 其他一切情况（状态为 blocked、有任何问号/确认/选项/报错/失败/跳过/待审方案/后续建议/输出截断看不清收尾，或只要有一丝不确定），一律保守输出 [ACTION]。\n"
    "2. 汇报正文：1到2句简短自然的中文（20-55字），像同事在群里汇报一样直接说明结果或卡点，保留关键文件名、命令、错误或数字；不要引号、不要换行、不要客套寒暄。"
)

SYSTEM_PROMPT_BRIEF = (
    "你是极简开发会话简报器。根据当前窗口最近的对话摘录、产物与状态，输出严格的单行 JSON："
    '{"goal":"...","now":"...","next":"..."}。\n'
    "严格要求（去掉一切废话、客套、表格符号和代码片段）：\n"
    "- goal：10-22字，一句话点明这一段正在推进的核心目标；\n"
    "- now：12-30字，直接说刚完成了什么或正在执行什么，保留关键文件名/数字；\n"
    "- next：10-24字，直接说下一步或当前卡点（无卡点可写如「可验收或继续下达指令」）；\n"
    "- 纯中文极简风格，不要 Markdown、不要引号包裹、不要换行。"
)

ACTION_SAFETY_RE = re.compile(
    r"[?？]|请确认|等待确认|待确认|待审批|请审批|是否需要|要不要|需要你|请选择|(?<!没有)(?<![无零未0])(?:报错|失败|异常|冲突|阻塞)"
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


def parse_chat_output(raw: str, status: str, max_len: int = 110):
    """Parse `[ACTION] ...` or `[FYI] ...` conservatively; default to `action` on any ambiguity."""
    if not raw:
        return "", "action"
    status_norm = (status or "").strip().lower()
    cleaned_raw = re.sub(r"^```[a-zA-Z]*\s*|\s*```$", "", raw.strip()).strip()

    # Fallback tolerance if a model replies in JSON
    if cleaned_raw.startswith("{") and cleaned_raw.endswith("}"):
        try:
            obj = json.loads(cleaned_raw)
            if isinstance(obj, dict) and isinstance(obj.get("summary"), str):
                tag = str(obj.get("kind") or "action").strip().lower()
                text = clean_summary(obj["summary"], max_len)
                kind = "fyi" if (status_norm == "done" and tag == "fyi" and not ACTION_SAFETY_RE.search(text)) else "action"
                return text, kind
        except Exception:
            pass

    lines = [ln.strip() for ln in cleaned_raw.splitlines() if ln.strip()]
    first = lines[0] if lines else ""
    m = re.match(r"^\[(FYI|ACTION)\]\s*(.+)$", first, flags=re.IGNORECASE)
    if m:
        tag = m.group(1).lower()
        body = m.group(2)
    else:
        tag = "action"
        body = first

    text = clean_summary(body, max_len)
    # Double conservative guard: blocked is NEVER fyi, and any question/error phrasing stays action
    if status_norm != "done" or tag != "fyi" or not text or ACTION_SAFETY_RE.search(text):
        kind = "action"
    else:
        kind = "fyi"
    return text, kind


def call_anthropic(cfg: dict, system_prompt: str, user_prompt: str) -> str:
    url = cfg["baseUrl"]
    if not url.endswith("/v1/messages"):
        url = url + ("/messages" if url.endswith("/v1") else "/v1/messages")
    # DeepSeek-Flash ignores thinking=disabled and needs a small thinking budget;
    # GPT-6.2/Claude respect thinking=disabled for 0 thinking tokens and fast replies.
    is_deepseek = "deepseek" in cfg["id"].lower()
    body = {
        "model": cfg["id"],
        "max_tokens": 512 if is_deepseek else 320,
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
            return block["text"]
    return ""


def call_openai(cfg: dict, system_prompt: str, user_prompt: str) -> str:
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
        return msg.get("content") or ""
    return ""


def summarize_with_model(model_id: str, system_prompt: str, user_prompt: str) -> str:
    cfg = load_model_config(model_id)
    if cfg["api"] == "anthropic-messages":
        return call_anthropic(cfg, system_prompt, user_prompt)
    return call_openai(cfg, system_prompt, user_prompt)


def main():
    primary = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else DEFAULT_MODELS[0]
    status = sys.argv[2] if len(sys.argv) > 2 else ""
    title = sys.argv[3] if len(sys.argv) > 3 else ""
    screen = sys.argv[4] if len(sys.argv) > 4 else ""
    mode = sys.argv[5] if len(sys.argv) > 5 else "card"
    if not screen.strip():
        out = {"summary": ""}
        if mode == "chat":
            out["kind"] = "action"
        print(json.dumps(out, ensure_ascii=False))
        return

    is_chat = mode == "chat"
    is_brief = mode == "brief"
    system_prompt = SYSTEM_PROMPT_BRIEF if is_brief else (SYSTEM_PROMPT_CHAT if is_chat else SYSTEM_PROMPT_CARD)
    max_len = 110 if is_chat else 48
    candidates = [primary] + [m for m in DEFAULT_MODELS if m != primary]
    user_prompt = (
        f"会话：{title}\n状态：{status}\n对话摘录：\n{screen}"
        if is_brief
        else f"窗口：{title}\n状态：{status}\n最近屏幕：\n{screen}"
    )
    last_err = ""
    for model_id in candidates:
        try:
            raw = summarize_with_model(model_id, system_prompt, user_prompt)
            if is_brief:
                cleaned_raw = re.sub(r"^```[a-zA-Z]*\s*|\s*```$", "", raw.strip()).strip()
                m = re.search(r"\{[\s\S]*\}", cleaned_raw)
                obj = json.loads(m.group(0) if m else cleaned_raw)
                if isinstance(obj, dict) and (obj.get("goal") or obj.get("now") or obj.get("next")):
                    out_brief = {
                        "goal": clean_summary(str(obj.get("goal") or ""), 38),
                        "now": clean_summary(str(obj.get("now") or ""), 54),
                        "next": clean_summary(str(obj.get("next") or ""), 46),
                        "model": model_id,
                    }
                    print(json.dumps(out_brief, ensure_ascii=False))
                    return
            elif is_chat:
                summary, kind = parse_chat_output(raw, status, max_len)
                if summary:
                    print(json.dumps({"summary": summary, "kind": kind, "model": model_id}, ensure_ascii=False))
                    return
            else:
                summary = clean_summary(raw, max_len)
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
    out = {"summary": "", "error": last_err}
    if is_chat:
        out["kind"] = "action"
    print(json.dumps(out, ensure_ascii=False))
    sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({"summary": "", "error": str(exc)}, ensure_ascii=False))
        sys.exit(1)
