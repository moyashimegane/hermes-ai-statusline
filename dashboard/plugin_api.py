"""ai-statusline backend routes: a thin dispatcher over statusline_core.py.

The Gateway imports this file once (a later edit would need a Gateway restart). Every request
re-reads statusline_core.py when its mtime changed, so the logic and new endpoints apply without
a restart. GET /api/plugins/ai-statusline/<name>?... runs ``statusline_core.ROUTES[name](query)``
in a worker thread.
"""
from __future__ import annotations

import asyncio
import importlib.util
import threading
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request

router = APIRouter()

_CORE_PATH = Path(__file__).with_name("statusline_core.py")
_state: dict = {"mtime": None, "module": None}
_lock = threading.Lock()


def _core():
    mtime = _CORE_PATH.stat().st_mtime_ns
    with _lock:
        if _state["module"] is None or _state["mtime"] != mtime:
            spec = importlib.util.spec_from_file_location("ai_statusline_core", _CORE_PATH)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            _state.update(mtime=mtime, module=module)
        return _state["module"]


@router.get("/{name}")
async def dispatch(name: str, request: Request):
    handler = getattr(_core(), "ROUTES", {}).get(name)
    if handler is None:
        raise HTTPException(status_code=404, detail=f"unknown endpoint: {name}")
    return await asyncio.to_thread(handler, dict(request.query_params))
