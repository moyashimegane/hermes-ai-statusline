"""ai-statusline logic: Claude Code / Codex plan windows, logins, git branch and live session facts.

Loaded by plugin_api.py, which re-reads this file when it changes (no Gateway restart).
Read-only, and no credential material ever leaves this module:
- Claude windows (5h, 1w, per-model weeks such as Fable) come from Hermes core's provider usage hook,
  which asks Claude Code itself (`get_usage`, zero inference) through the claude-subscription plugin.
- The Claude login comes from `claude auth status` (email, plan), run with the env that plugin gives
  its own Claude Code children, so it names the login whose usage is shown.
- Codex windows and login come from `codex app-server` (`account/rateLimits/read`, `account/read`).
- The git branch of a working directory comes from `git branch --show-current`.
- A session's stored model and cwd come from its state.db row (read-only), for the time before the
  Gateway's next `session.info` event reaches the desktop.
"""
from __future__ import annotations

import json
import os
import queue
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

CLAUDE_PROVIDER = "claude-subscription-directsdk-experimental"
USAGE_TTL = 60        # seconds a usage answer is reused
ACCOUNT_TTL = 300     # seconds a login answer is reused
GIT_TTL = 5           # seconds a branch answer is reused (ccstatusline's gitCacheTtlSeconds)
FORCED_MIN_AGE = 10   # a refresh=1 request reuses an answer younger than this
CODEX_TIMEOUT = 20
HOME = Path.home()
CLAUDE_PATHS = (HOME / ".local/bin/claude", Path("/opt/homebrew/bin/claude"), Path("/usr/local/bin/claude"))
CODEX_PATHS = (Path("/opt/homebrew/bin/codex"), Path("/usr/local/bin/codex"), HOME / ".local/bin/codex")
EXTRA_PATH = ("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin")

_cache: dict[str, tuple[float, object]] = {}
_key_locks: dict[str, threading.Lock] = {}
_guard = threading.Lock()


def _iso(value) -> str | None:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        value = datetime.fromtimestamp(float(value), timezone.utc)
    if isinstance(value, datetime):
        return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).isoformat()
    return None


def _cached(key: str, ttl: float, fn, force: bool = False):
    """``fn()`` reused for ``ttl`` seconds; one fetch per key at a time; a forced read still reuses a fresh answer."""
    max_age = FORCED_MIN_AGE if force else ttl
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < max_age:
        return hit[1]
    with _guard:
        lock = _key_locks.setdefault(key, threading.Lock())
    with lock:
        hit = _cache.get(key)
        if hit and time.monotonic() - hit[0] < max_age:
            return hit[1]
        try:
            value = fn()
        except Exception as error:  # a broken source shows as an error line, never a 500
            value = {"error": f"{type(error).__name__}: {str(error)[:200]}"}
        _cache[key] = (time.monotonic(), value)
        return value


def _which(name: str, candidates) -> str | None:
    found = shutil.which(name)
    if found:
        return found
    return next((str(p) for p in candidates if os.access(p, os.X_OK)), None)


def _child_env(executable: str) -> dict:
    env = dict(os.environ)
    parts = [p for p in env.get("PATH", "").split(os.pathsep) if p]
    for extra in (str(Path(executable).parent), *EXTRA_PATH):
        if extra not in parts:
            parts.append(extra)
    env["PATH"] = os.pathsep.join(parts)
    return env


# ── Claude ────────────────────────────────────────────────────────────

def _claude_key(label: str) -> str:
    if label == "Current session":
        return "5h"
    if label == "Current week":
        return "1w"
    if label.endswith(" week"):
        return f"1w {label[:-len(' week')]}"
    return label


def claude_usage() -> dict:
    from agent.account_usage import fetch_account_usage

    snapshot = fetch_account_usage(CLAUDE_PROVIDER, read_only=True)
    if snapshot is None:
        return {"windows": [], "error": "Claude usage unavailable (provider plugin not loaded?)"}
    windows = [
        {"key": _claude_key(w.label), "label": w.label, "used_percent": float(w.used_percent),
         "resets_at": _iso(w.reset_at)}
        for w in snapshot.windows if w.used_percent is not None
    ]
    return {"windows": windows, "error": snapshot.unavailable_reason or None,
            "fetched_at": _iso(snapshot.fetched_at)}


# Claude Code reports an API key's auth (no account email) whenever one of these is exported; the
# Gateway's env can carry them for the anthropic API provider. The subscription plugin drops the same.
API_CREDENTIAL_ENV = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_FOUNDRY_API_KEY")


def _claude_env(executable: str) -> dict:
    """The env the claude-subscription plugin gives its own Claude Code children (same login and config
    dir as the usage probe); without that plugin loaded, this env minus the API credentials."""
    env = _child_env(executable)
    setup = next((module for name, module in list(sys.modules.items())
                  if name.endswith("directsdk_setup") and callable(getattr(module, "_child_env", None))), None)
    if setup is not None:
        try:
            return setup._child_env(env)
        except Exception:  # its login guards (logged out, unscoped secret) fall back to the plain env
            pass
    for key in API_CREDENTIAL_ENV:
        env.pop(key, None)
    return env


def claude_account() -> dict:
    executable = _which("claude", CLAUDE_PATHS)
    if executable is None:
        return {"error": "claude CLI not found"}
    done = subprocess.run([executable, "auth", "status"], capture_output=True, text=True, timeout=20,
                          stdin=subprocess.DEVNULL, env=_claude_env(executable))
    try:
        data = json.loads(done.stdout)
    except ValueError:
        return {"error": f"claude auth status exited {done.returncode}"}
    if not data.get("loggedIn"):
        return {"email": None, "plan": None, "error": "Claude Code is logged out"}
    return {"email": data.get("email"), "plan": data.get("planTier") or data.get("subscriptionType")}


# ── Codex ─────────────────────────────────────────────────────────────

def _duration_key(minutes) -> str:
    if not isinstance(minutes, (int, float)) or minutes <= 0:
        return "?"
    if minutes % 10080 == 0:
        return f"{int(minutes // 10080)}w"
    if minutes % 1440 == 0:
        return f"{int(minutes // 1440)}d"
    if minutes % 60 == 0:
        return f"{int(minutes // 60)}h"
    return f"{int(minutes)}m"


def _codex_windows(limit: dict, suffix: str = "") -> list:
    windows = []
    for slot in ("primary", "secondary"):
        window = limit.get(slot)
        if not isinstance(window, dict) or not isinstance(window.get("usedPercent"), (int, float)):
            continue
        key = _duration_key(window.get("windowDurationMins"))
        windows.append({"key": f"{key} {suffix}".strip(), "label": f"{key} {suffix}".strip(),
                        "used_percent": float(window["usedPercent"]), "resets_at": _iso(window.get("resetsAt"))})
    return windows


def _app_server_answers(executable: str, requests: list[dict]) -> dict:
    """Send JSON-RPC ``requests`` to a short-lived ``codex app-server``; {id: response} for those answered in time."""
    child = subprocess.Popen([executable, "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, text=True, env=_child_env(executable))
    lines: queue.Queue = queue.Queue()

    def pump():
        for line in child.stdout:
            lines.put(line)
        lines.put(None)

    threading.Thread(target=pump, name="ai-statusline-codex", daemon=True).start()
    wanted = {r["id"] for r in requests if "id" in r}
    answers: dict = {}
    try:
        child.stdin.write(json.dumps({"method": "initialize", "id": 0, "params": {
            "clientInfo": {"name": "ai_statusline", "title": "ai-statusline", "version": "1.0.0"}}}) + "\n")
        child.stdin.write(json.dumps({"method": "initialized"}) + "\n")
        for request in requests:
            child.stdin.write(json.dumps(request) + "\n")
        child.stdin.flush()
        deadline = time.monotonic() + CODEX_TIMEOUT
        while wanted - answers.keys():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                line = lines.get(timeout=remaining)
            except queue.Empty:
                break
            if line is None:
                break
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if isinstance(message, dict) and message.get("id") in wanted:
                answers[message["id"]] = message
    finally:
        try:
            child.stdin.close()
        except OSError:
            pass
        child.terminate()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()
    return answers


def codex_status() -> dict:
    executable = _which("codex", CODEX_PATHS)
    if executable is None:
        return {"windows": [], "error": "codex CLI not found"}
    answers = _app_server_answers(executable, [
        {"method": "account/rateLimits/read", "id": 1},
        {"method": "account/read", "id": 2, "params": {"refreshToken": False}},
    ])
    result: dict = {"windows": [], "email": None, "plan": None, "error": None}
    limits_answer, account_answer = answers.get(1), answers.get(2)
    if limits_answer and isinstance(limits_answer.get("result"), dict):
        body = limits_answer["result"]
        main = body.get("rateLimits") if isinstance(body.get("rateLimits"), dict) else {}
        result["windows"] = _codex_windows(main)
        result["plan"] = main.get("planType")
        by_id = body.get("rateLimitsByLimitId") if isinstance(body.get("rateLimitsByLimitId"), dict) else {}
        for limit_id, limit in by_id.items():
            if isinstance(limit, dict) and limit_id != main.get("limitId"):
                result["windows"] += _codex_windows(limit, str(limit.get("limitName") or limit_id))
    else:
        error = (limits_answer or {}).get("error")
        result["error"] = (error or {}).get("message") if isinstance(error, dict) else "no rate-limit answer from codex"
    account = ((account_answer or {}).get("result") or {}).get("account")
    if isinstance(account, dict):
        result["email"] = account.get("email")
        result["plan"] = result["plan"] or account.get("planType")
    result["fetched_at"] = _iso(datetime.now(timezone.utc))
    return result


# ── git ───────────────────────────────────────────────────────────────

def git_branch(cwd: str) -> str | None:
    path = Path(cwd)
    if not cwd or not path.is_absolute() or not path.is_dir():
        return None
    git = _which("git", (Path("/usr/bin/git"), Path("/opt/homebrew/bin/git")))
    if git is None:
        return None
    for args in (("branch", "--show-current"), ("rev-parse", "--short", "HEAD")):
        done = subprocess.run([git, "-C", str(path), *args], capture_output=True, text=True, timeout=5,
                              stdin=subprocess.DEVNULL)
        if done.returncode == 0 and done.stdout.strip():
            return done.stdout.strip()
    return None


# ── routes ────────────────────────────────────────────────────────────

def merge_usage(account: dict, claude: dict, codex: dict) -> dict:
    return {
        "claude": {"email": account.get("email"), "plan": account.get("plan"), "account_error": account.get("error"),
                   "windows": claude.get("windows") or [], "error": claude.get("error"),
                   "fetched_at": claude.get("fetched_at")},
        "codex": {"email": codex.get("email"), "plan": codex.get("plan"), "windows": codex.get("windows") or [],
                  "error": codex.get("error"), "fetched_at": codex.get("fetched_at")},
        "now": _iso(datetime.now(timezone.utc)),
    }


_pool = ThreadPoolExecutor(max_workers=3, thread_name_prefix="ai-statusline")
_login_mark: tuple | None = None
_login_mark_lock = threading.Lock()


def _claude_login_mark() -> tuple | None:
    """Changes whenever the Claude login is rewritten. Orca's account switch writes the config dir's
    `.credentials.json` (and the keychain); a token refresh rewrites it too. Only the file's stat is read."""
    executable = _which("claude", CLAUDE_PATHS)
    env = _claude_env(executable) if executable else dict(os.environ)
    folder = Path(env["CLAUDE_CONFIG_DIR"]).expanduser() if env.get("CLAUDE_CONFIG_DIR") else HOME / ".claude"
    try:
        stat = (folder / ".credentials.json").stat()
    except OSError:
        return None
    return (stat.st_mtime_ns, stat.st_size)


def _forget_claude_on_login_change() -> bool:
    """Drop the cached Claude login and windows once the login changed, so a switch shows on the next poll."""
    global _login_mark
    mark = _claude_login_mark()
    with _login_mark_lock:
        changed = _login_mark is not None and mark != _login_mark
        _login_mark = mark
    if changed:
        _cache.pop("claude.account", None)
        _cache.pop("claude.usage", None)
    return changed


def usage_route(params: dict) -> dict:
    """GET /usage[?refresh=1]: the three sources asked in parallel, each behind its own cache."""
    force = str(params.get("refresh", "")) in ("1", "true")
    _forget_claude_on_login_change()
    account = _pool.submit(_cached, "claude.account", ACCOUNT_TTL, claude_account, force)
    claude = _pool.submit(_cached, "claude.usage", USAGE_TTL, claude_usage, force)
    codex = _pool.submit(_cached, "codex", USAGE_TTL, codex_status, force)
    return merge_usage(account.result(), claude.result(), codex.result())


def git_route(params: dict) -> dict:
    """GET /git?cwd=<abs path>."""
    cwd = str(params.get("cwd", ""))
    return _cached(f"git:{cwd}", GIT_TTL, lambda: {"branch": git_branch(cwd)})


# ── stored session facts ──────────────────────────────────────────────

SESSION_TTL = 30


def stored_session(sid: str) -> dict:
    """The stored row of a session (state.db, read-only): its model, cwd and the prompt size of its last
    call (``model_config._usage_anchor.prompt_tokens``). Fills the strip until the Gateway's next
    session.info event for that session; {"found": False} for an unknown id."""
    if not sid:
        return {"found": False}
    try:
        from hermes_constants import get_hermes_home
        home = Path(get_hermes_home())
    except Exception:
        home = HOME / ".hermes"
    database = home / "state.db"
    if not database.exists():
        return {"found": False}
    connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True, timeout=2)
    try:
        row = connection.execute("SELECT id, model, cwd, model_config FROM sessions WHERE id = ?", (sid,)).fetchone()
    finally:
        connection.close()
    if row is None:
        return {"found": False}
    try:
        config = json.loads(row[3] or "{}")
    except ValueError:
        config = {}
    anchor = config.get("_usage_anchor") if isinstance(config, dict) else None
    prompt_tokens = anchor.get("prompt_tokens") if isinstance(anchor, dict) else None
    return {"found": True, "stored_session_id": row[0], "model": row[1] or "", "cwd": row[2] or "",
            "last_prompt_tokens": prompt_tokens if isinstance(prompt_tokens, int) else None}


def session_route(params: dict) -> dict:
    """GET /session?id=<stored session id>."""
    sid = str(params.get("id", ""))
    return _cached(f"session:{sid}", SESSION_TTL, lambda: stored_session(sid))


# ── Orca accounts (list and switch, the way Orca's own switcher does) ───

ORCA_RUNTIME = HOME / "Library/Application Support/orca/orca-runtime.json"
ORCA_TIMEOUT = 20
ORCA_SELECT = {"claude": "accounts.selectClaude", "codex": "accounts.selectCodex"}


def _orca_rpc(method: str, params: dict):
    """One request to the running Orca over its local socket, with the owner token Orca writes to
    orca-runtime.json for its own `orca` CLI. The token is read per request and never returned."""
    try:
        meta = json.loads(ORCA_RUNTIME.read_text())
    except (OSError, ValueError):
        raise RuntimeError("Orcaが動いていません")
    path = next((t.get("endpoint") for t in meta.get("transports") or [] if t.get("kind") == "unix"), None)
    token = meta.get("authToken")
    if not path or not token:
        raise RuntimeError("Orcaの接続先が見つかりません")
    request_id = str(uuid.uuid4())
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(ORCA_TIMEOUT)
        try:
            sock.connect(path)
        except OSError:
            raise RuntimeError("Orcaにつながりません（Orcaが閉じています）")
        sock.sendall((json.dumps({"id": request_id, "authToken": token, "method": method, "params": params}) + "\n").encode())
        buffer = b""
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                raise RuntimeError("Orcaが答えずに接続を閉じました")
            buffer += chunk
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                if not line.strip():
                    continue
                frame = json.loads(line)
                if "_keepalive" in frame:
                    continue
                if frame.get("id") != request_id:
                    raise RuntimeError("Orcaから別の要求への答えが返りました")
                if not frame.get("ok"):
                    error = frame.get("error")
                    message = error.get("message") or error.get("code") if isinstance(error, dict) else error
                    raise RuntimeError(f"Orca: {message}")
                return frame.get("result")


def _accounts_view(snapshot: dict) -> dict:
    """Orca's accounts snapshot cut to what the bar shows: per provider, the host's accounts (WSL ones
    left out) with the active one marked, and Codex's system-default login (~/.codex) when it has one."""
    view = {}
    for provider in ORCA_SELECT:
        part = (snapshot or {}).get(provider) or {}
        by_runtime = part.get("activeAccountIdsByRuntime") or {}
        active = by_runtime.get("host") if "host" in by_runtime else part.get("activeAccountId")
        active = active if isinstance(active, str) else None
        accounts = [{"id": a["id"], "email": a.get("email") or a["id"], "active": a["id"] == active}
                    for a in part.get("accounts") or []
                    if a.get("id") and (a.get("managedAuthRuntime") or a.get("managedHomeRuntime") or "host") == "host"]
        system = part.get("systemDefault")
        view[provider] = {
            "accounts": accounts,
            "system": ({"email": system.get("email"), "active": active is None}
                       if isinstance(system, dict) and system.get("hasAuth") else None),
        }
    return view


def accounts_route(params: dict) -> dict:
    """GET /accounts: Orca's Claude and Codex accounts and which one is selected (no usage refresh)."""
    try:
        return _accounts_view(_orca_rpc("accounts.list", {"refreshUsage": False}))
    except Exception as error:
        return {"error": str(error)[:200]}


def select_route(params: dict) -> dict:
    """GET /select?provider=claude|codex&id=<account id>|system: switch the way Orca's own switcher does
    (Orca writes the shared login; Hermes' next Claude turn runs on it), then drop the cached figures."""
    provider = str(params.get("provider", ""))
    account = str(params.get("id", ""))
    if provider not in ORCA_SELECT or not account:
        return {"error": "provider と id が要ります"}
    try:
        _orca_rpc(ORCA_SELECT[provider], {"accountId": None if account == "system" else account})
        view = _accounts_view(_orca_rpc("accounts.list", {"refreshUsage": False}))
    except Exception as error:
        return {"error": str(error)[:200]}
    if provider == "claude":
        _forget_claude_on_login_change()
        _cache.pop("claude.account", None)
        _cache.pop("claude.usage", None)
    else:
        _cache.pop("codex", None)
    return {"ok": True, "accounts": view}


ROUTES = {"usage": usage_route, "git": git_route, "session": session_route,
          "accounts": accounts_route, "select": select_route}
