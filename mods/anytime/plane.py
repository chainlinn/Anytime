#!/usr/bin/env python3
"""Read-only Plane REST API v1 sync helper for the Anytime Herdr panel.

Reads local connection config from (in priority order):
  1. ~/.config/herdr-app/plane.json
  2. ~/.plane.json
  3. Environment variables: PLANE_URL, PLANE_WORKSPACE, PLANE_API_KEY
     (optional: PLANE_PROJECTS, PLANE_ASSIGNEE, PLANE_INCLUDE_BACKLOG)

Never exposes API keys in stdout/stderr; outputs a single compact JSON snapshot
grouped for minimal read-only daily focus rendering.
"""
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import ipaddress
import json
import os
import ssl
import sys
from typing import Optional
import urllib.error
import urllib.parse
import urllib.request

CONFIG_PATHS = [
    os.path.expanduser("~/.config/herdr-app/plane.json"),
    os.path.expanduser("~/.plane.json"),
]
DEFAULT_BASE_URL = "https://api.plane.so"
MAX_PAGES_PER_PROJECT = 5
MAX_PROJECTS = 16
REQUEST_TIMEOUT_SEC = 10

PRIORITY_RANK = {
    "urgent": 0,
    "high": 1,
    "medium": 2,
    "low": 3,
    "none": 4,
    "": 4,
}


def is_private_or_local_url(url: str) -> bool:
    try:
        host = (urllib.parse.urlparse(url).hostname or "").strip().lower()
        if not host:
            return False
        if host in ("localhost", "127.0.0.1", "::1"):
            return True
        if host.endswith((".local", ".lan", ".internal", ".home", ".corp")):
            return True
        try:
            ip = ipaddress.ip_address(host)
            return ip.is_private or ip.is_loopback or ip.is_link_local
        except ValueError:
            return False
    except Exception:
        return False


def normalize_api_root(raw_url: str) -> str:
    url = (raw_url or DEFAULT_BASE_URL).strip().rstrip("/")
    if not url:
        url = DEFAULT_BASE_URL
    if not url.startswith(("http://", "https://")):
        url = "https://" + url
    if url.endswith("/api/v1"):
        return url
    if url.endswith("/api"):
        return url + "/v1"
    return url + "/api/v1"


def load_config():
    cfg = {}
    source_path = None
    for p in CONFIG_PATHS:
        if os.path.isfile(p):
            try:
                try:
                    if (os.stat(p).st_mode & 0o077) != 0:
                        os.chmod(p, 0o600)
                except OSError:
                    pass
                with open(p, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if isinstance(data, dict):
                    cfg = data
                    source_path = p
                    break
            except Exception as e:
                return None, p, f"配置文件解析失败：{e}"

    base_url = str(cfg.get("baseUrl") or cfg.get("url") or os.environ.get("PLANE_URL") or "").strip()
    workspace = str(cfg.get("workspace") or cfg.get("workspaceSlug") or os.environ.get("PLANE_WORKSPACE") or "").strip()
    api_key = str(cfg.get("apiKey") or cfg.get("token") or os.environ.get("PLANE_API_KEY") or "").strip()

    if not workspace or not api_key:
        return None, source_path or CONFIG_PATHS[0], None

    raw_projects = cfg.get("projects")
    if raw_projects is None and os.environ.get("PLANE_PROJECTS"):
        raw_projects = [s.strip() for s in os.environ["PLANE_PROJECTS"].split(",") if s.strip()]
    projects = []
    if isinstance(raw_projects, list):
        projects = [str(x).strip() for x in raw_projects if str(x).strip()]
    elif isinstance(raw_projects, str) and raw_projects.strip():
        projects = [s.strip() for s in raw_projects.split(",") if s.strip()]

    assignee = str(cfg.get("assignee") or os.environ.get("PLANE_ASSIGNEE") or "me").strip()
    include_backlog = bool(
        cfg.get("includeBacklog")
        if "includeBacklog" in cfg
        else str(os.environ.get("PLANE_INCLUDE_BACKLOG") or "").lower() in ("1", "true", "yes")
    )
    insecure = bool(cfg.get("insecureSkipVerify", False))

    return {
        "apiRoot": normalize_api_root(base_url),
        "baseUrl": (base_url or DEFAULT_BASE_URL).strip().rstrip("/"),
        "workspace": workspace,
        "apiKey": api_key,
        "projects": projects,
        "assignee": assignee or "me",
        "includeBacklog": include_backlog,
        "insecure": insecure,
    }, source_path, None


class PlaneClient:
    def __init__(self, cfg: dict):
        self.api_root = cfg["apiRoot"]
        self.workspace = cfg["workspace"]
        self.api_key = cfg["apiKey"]
        self.bypass_proxy = is_private_or_local_url(self.api_root)
        self.ssl_ctx = None
        if cfg.get("insecure"):
            self.ssl_ctx = ssl.create_default_context()
            self.ssl_ctx.check_hostname = False
            self.ssl_ctx.verify_mode = ssl.CERT_NONE
        handlers = []
        if self.bypass_proxy:
            handlers.append(urllib.request.ProxyHandler({}))
        if self.ssl_ctx is not None:
            handlers.append(urllib.request.HTTPSHandler(context=self.ssl_ctx))
        self.opener = urllib.request.build_opener(*handlers)

    def get_json(self, path: str, query: Optional[dict] = None):
        url = f"{self.api_root}{path}"
        if query:
            qs = urllib.parse.urlencode({k: v for k, v in query.items() if v is not None and v != ""})
            if qs:
                url = f"{url}?{qs}"
        req = urllib.request.Request(
            url,
            headers={
                "X-API-Key": self.api_key,
                "Accept": "application/json",
                "User-Agent": "Anytime-Plane/1.0",
            },
            method="GET",
        )
        with self.opener.open(req, timeout=REQUEST_TIMEOUT_SEC) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw) if raw.strip() else {}


def unwrap_results(payload):
    if isinstance(payload, list):
        return payload, None, False
    if isinstance(payload, dict):
        items = payload.get("results")
        if isinstance(items, list):
            next_cursor = payload.get("next_cursor")
            has_next = bool(payload.get("next_page_results"))
            return items, next_cursor, has_next
    return [], None, False


def extract_assignee_ids(raw_assignees):
    ids = set()
    if not isinstance(raw_assignees, list):
        return ids
    for a in raw_assignees:
        if isinstance(a, str) and a.strip():
            ids.add(a.strip().lower())
        elif isinstance(a, dict):
            for k in ("id", "email"):
                v = a.get(k)
                if isinstance(v, str) and v.strip():
                    ids.add(v.strip().lower())
    return ids


def local_today_str() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def iso_to_local_day(ts: Optional[str]) -> str:
    if not ts or not isinstance(ts, str):
        return ""
    s = ts.strip()
    if len(s) == 10 and s[4] == "-" and s[7] == "-":
        return s
    try:
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is not None:
            dt = dt.astimezone()
        return dt.strftime("%Y-%m-%d")
    except Exception:
        return s[:10] if len(s) >= 10 else ""


def fetch_project_bundle(client: PlaneClient, project: dict):
    pid = project.get("id")
    ws = urllib.parse.quote(client.workspace, safe="")
    pid_q = urllib.parse.quote(str(pid), safe="")

    # 1. Fetch project workflow states (maps state UUID -> { name, group, color })
    states_map = {}
    try:
        st_payload = client.get_json(f"/workspaces/{ws}/projects/{pid_q}/states/")
        st_rows, _, _ = unwrap_results(st_payload)
        for st in st_rows:
            if not isinstance(st, dict) or not st.get("id"):
                continue
            states_map[str(st["id"])] = {
                "name": str(st.get("name") or ""),
                "group": str(st.get("group") or "").lower(),
                "color": str(st.get("color") or ""),
            }
    except Exception:
        pass

    # 2. Fetch work items (try modern /work-items/ first, seamlessly fall back to legacy /issues/ on 404)
    endpoint = f"/workspaces/{ws}/projects/{pid_q}/work-items/"
    items = []
    cursor = None
    for page in range(MAX_PAGES_PER_PROJECT):
        query = {"per_page": 100}
        if cursor:
            query["cursor"] = cursor
        try:
            payload = client.get_json(endpoint, query)
        except urllib.error.HTTPError as e:
            if e.code == 404 and page == 0 and endpoint.endswith("/work-items/"):
                endpoint = f"/workspaces/{ws}/projects/{pid_q}/issues/"
                payload = client.get_json(endpoint, query)
            else:
                raise
        rows, next_cursor, has_next = unwrap_results(payload)
        items.extend(rows)
        if not has_next or not next_cursor or not rows:
            break
        cursor = next_cursor

    return project, states_map, items


def sync_plane():
    cfg, cfg_path, cfg_err = load_config()
    if cfg_err:
        return {
            "status": "error",
            "error": cfg_err,
            "configPath": cfg_path,
        }
    if not cfg:
        return {
            "status": "unconfigured",
            "configPath": cfg_path,
        }

    client = PlaneClient(cfg)
    ws_q = urllib.parse.quote(cfg["workspace"], safe="")

    # Resolve current user when assignee == "me" (gracefully optional if endpoint unavailable)
    me_ids = set()
    me_name = ""
    assignee_mode = cfg["assignee"].lower()
    if assignee_mode == "me":
        try:
            me = client.get_json("/users/me/")
            if isinstance(me, dict):
                if me.get("id"):
                    me_ids.add(str(me["id"]).strip().lower())
                if me.get("email"):
                    me_ids.add(str(me["email"]).strip().lower())
                me_name = str(
                    me.get("display_name")
                    or " ".join(p for p in (me.get("first_name"), me.get("last_name")) if p)
                    or me.get("email")
                    or ""
                ).strip()
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                return {
                    "status": "error",
                    "error": "Plane API Key 无效或无权限（HTTP %d）" % e.code,
                    "workspace": cfg["workspace"],
                }
        except Exception:
            pass
    elif assignee_mode != "all":
        me_ids.add(assignee_mode)

    # Fetch projects
    try:
        proj_payload = client.get_json(f"/workspaces/{ws_q}/projects/")
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            msg = f"Plane 鉴权失败（HTTP {e.code}），请检查 apiKey"
        elif e.code == 404:
            msg = f"未找到工作区「{cfg['workspace']}」（HTTP 404）"
        else:
            msg = f"读取 Plane 项目失败（HTTP {e.code}）"
        return {"status": "error", "error": msg, "workspace": cfg["workspace"]}
    except Exception as e:
        return {"status": "error", "error": f"无法连接 Plane：{e}", "workspace": cfg["workspace"]}

    raw_projects, _, _ = unwrap_results(proj_payload)
    active_projects = [p for p in raw_projects if isinstance(p, dict) and p.get("id") and not p.get("archived_at")]

    if cfg["projects"]:
        want = {x.lower() for x in cfg["projects"]}
        active_projects = [
            p for p in active_projects
            if str(p.get("id") or "").lower() in want
            or str(p.get("identifier") or "").lower() in want
            or str(p.get("name") or "").lower() in want
        ]

    active_projects = active_projects[:MAX_PROJECTS]
    today = local_today_str()
    started = []
    unstarted = []
    backlog = []
    done_today = []
    project_errors = []

    if active_projects:
        with ThreadPoolExecutor(max_workers=min(4, len(active_projects))) as pool:
            futs = [pool.submit(fetch_project_bundle, client, p) for p in active_projects]
            for fut in as_completed(futs):
                try:
                    proj, states_map, rows = fut.result()
                except Exception as e:
                    project_errors.append(str(e))
                    continue

                p_ident = str(proj.get("identifier") or "").strip()
                p_name = str(proj.get("name") or p_ident or "").strip()

                for raw in rows:
                    if not isinstance(raw, dict) or not raw.get("id"):
                        continue
                    if raw.get("archived_at") or raw.get("deleted_at") or raw.get("is_draft"):
                        continue

                    # Assignee filter
                    if assignee_mode != "all" and me_ids:
                        aids = extract_assignee_ids(raw.get("assignees"))
                        if not (aids & me_ids):
                            continue

                    # Resolve workflow state group & color
                    st_raw = raw.get("state")
                    st_info = {}
                    if isinstance(st_raw, dict):
                        st_info = {
                            "name": str(st_raw.get("name") or ""),
                            "group": str(st_raw.get("group") or "").lower(),
                            "color": str(st_raw.get("color") or ""),
                        }
                    elif isinstance(st_raw, str):
                        st_info = states_map.get(st_raw, {})

                    group = st_info.get("group") or ""
                    if group == "cancelled":
                        continue

                    seq = raw.get("sequence_id")
                    key = f"{p_ident}-{seq}" if (p_ident and seq is not None) else (str(seq) if seq is not None else "")
                    priority = str(raw.get("priority") or "none").lower()
                    target_date = str(raw.get("target_date") or "").strip()[:10]
                    updated_at = str(raw.get("updated_at") or "")
                    completed_day = iso_to_local_day(raw.get("completed_at") or raw.get("updated_at"))

                    entry = {
                        "id": str(raw["id"]),
                        "key": key,
                        "title": str(raw.get("name") or "").strip() or "(无标题)",
                        "project": p_ident or p_name,
                        "projectName": p_name,
                        "stateName": st_info.get("name") or "",
                        "stateGroup": group or "unstarted",
                        "stateColor": st_info.get("color") or "",
                        "priority": priority,
                        "targetDate": target_date,
                        "updatedAt": updated_at,
                    }

                    if group == "started":
                        started.append(entry)
                    elif group == "completed":
                        if completed_day == today:
                            done_today.append(entry)
                    elif group == "backlog":
                        if cfg["includeBacklog"]:
                            backlog.append(entry)
                    else:
                        # unstarted or unknown active state
                        unstarted.append(entry)

    def sort_active(lst):
        # Overdue / due today first, then priority (urgent -> high -> medium -> low -> none), then recently updated
        def sort_key(it):
            td = it["targetDate"]
            due_bucket = 0 if (td and td <= today) else 1
            due_val = td if td else "9999-99-99"
            pr = PRIORITY_RANK.get(it["priority"], 4)
            return (due_bucket, pr, due_val, it["key"])
        lst.sort(key=sort_key)

    sort_active(started)
    sort_active(unstarted)
    sort_active(backlog)
    done_today.sort(key=lambda it: it["updatedAt"], reverse=True)

    return {
        "status": "ok",
        "workspace": cfg["workspace"],
        "projectCount": len(active_projects),
        "singleProject": len(active_projects) == 1,
        "me": me_name,
        "assigneeMode": assignee_mode,
        "today": today,
        "syncedAt": int(datetime.now(timezone.utc).timestamp() * 1000),
        "started": started,
        "unstarted": unstarted,
        "backlog": backlog,
        "doneToday": done_today,
        "counts": {
            "started": len(started),
            "unstarted": len(unstarted),
            "active": len(started) + len(unstarted),
            "backlog": len(backlog),
            "doneToday": len(done_today),
        },
        "warning": f"{len(project_errors)} 个项目同步失败" if project_errors else "",
    }


def main():
    try:
        out = sync_plane()
    except Exception as exc:
        out = {"status": "error", "error": str(exc)}
    print(json.dumps(out, ensure_ascii=False))


if __name__ == "__main__":
    main()
