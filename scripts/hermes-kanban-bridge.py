#!/usr/bin/env python3
"""
JSON bridge for Joshu → Hermes Kanban (uses kanban_db directly, same as CLI).

Reads one JSON object from stdin, writes one JSON object to stdout.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional


def _connect_board(board=None):
    """Open the database of a Kanban board. Hermes v0.23 moved ``connect`` from
    ``hermes_cli.kanban_db`` to ``hermes_cli.kanban_db_connect`` (change hermes-v0234-upgrade)."""
    try:
        from hermes_cli.kanban_db_connect import connect
    except ImportError:
        from hermes_cli.kanban_db import connect
    return connect(board=board)

HERMES_AGENT_ROOT = Path(__file__).resolve().parent.parent
if str(HERMES_AGENT_ROOT) not in sys.path:
    env_root = os.environ.get("HERMES_AGENT_ROOT", "").strip()
    if env_root:
        candidate = Path(env_root).resolve()
        if candidate.is_dir():
            sys.path.insert(0, str(candidate))
    else:
        sibling = HERMES_AGENT_ROOT.parent / "hermes-agent"
        if sibling.is_dir():
            sys.path.insert(0, str(sibling))


def _respond(payload: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload))
    sys.stdout.flush()


def _fail(message: str, **extra: Any) -> None:
    body: Dict[str, Any] = {"success": False, "error": message}
    body.update(extra)
    _respond(body)


def _parse_skills(raw: Any) -> Optional[List[str]]:
    if raw is None:
        return None
    if isinstance(raw, str):
        parts = [p.strip() for p in raw.split(",")]
    elif isinstance(raw, list):
        parts = [str(p).strip() for p in raw]
    else:
        return None
    normalized = [p for p in parts if p]
    return normalized or None


def _task_summary(task: Any, *, include_body: bool = False) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "task_id": task.id,
        "title": task.title,
        "status": task.status,
        "assignee": task.assignee,
        "idempotency_key": getattr(task, "idempotency_key", None),
        # Block kind (see openspec/glossary.md). "needs_input" marks an owner question.
        "block_kind": getattr(task, "block_kind", None),
        # Skills that Hermes preloads for the worker (hermes --skills).
        "skills": getattr(task, "skills", None),
        # Tenant "owner" is the owner-task mark (openspec/glossary.md, "Owner projects").
        "tenant": getattr(task, "tenant", None),
        "created_by": getattr(task, "created_by", None),
        "goal_mode": bool(getattr(task, "goal_mode", False)),
    }
    created = getattr(task, "created_at", None)
    if created is not None:
        out["created_at"] = created
    completed = getattr(task, "completed_at", None)
    if completed is not None:
        out["completed_at"] = completed
    if include_body:
        out["body"] = task.body
    return out


def _payload_block_kind(kanban_db: Any, payload: Dict[str, Any]) -> "tuple[Optional[str], Optional[str]]":
    """Read the optional block kind of a payload. Return (error, kind)."""
    raw = payload.get("kind")
    if raw is None:
        return None, None
    kind = str(raw).strip()
    if not kind:
        return None, None
    valid = getattr(kanban_db, "VALID_BLOCK_KINDS", None)
    if valid is None:
        return "this Hermes version does not support block kinds", None
    if kind not in valid:
        return f"kind must be one of {sorted(valid)}", None
    return None, kind


# Events that start or end a blocked period. The most recent one explains the
# task's *current* blocked status; older ``blocked`` reasons may be stale.
_BLOCK_CAUSE_EVENTS = frozenset({"blocked", "block_loop_detected", "gave_up", "unblocked"})

# Reasons the bridge itself writes when a caller omits one — not a real question.
_PLACEHOLDER_BLOCK_REASONS = frozenset({"blocked"})


def _block_cause(events: List[Any]) -> Optional[Dict[str, Any]]:
    """Why the task is blocked right now.

    ``source`` is ``worker`` when a worker/operator called kanban_block with a
    reason, and ``system`` when Hermes's circuit breaker parked the task
    (``gave_up``: repeated crashes, spawn failures, timeouts, or clean exits
    without kanban_complete/kanban_block). System blocks carry no owner question.
    """
    for ev in reversed(events):
        if ev.kind not in _BLOCK_CAUSE_EVENTS:
            continue
        if ev.kind == "unblocked":
            return None
        payload = ev.payload if isinstance(ev.payload, dict) else {}
        if ev.kind == "gave_up":
            return {
                "source": "system",
                "event": ev.kind,
                "error": str(payload.get("error") or "").strip()[:500] or None,
                "trigger": str(payload.get("trigger_outcome") or "").strip() or None,
                "protocol_violations": payload.get("protocol_violations"),
            }
        reason = payload.get("reason")
        reason = reason.strip() if isinstance(reason, str) else ""
        if reason.lower() in _PLACEHOLDER_BLOCK_REASONS:
            reason = ""
        return {
            "source": "worker" if reason else "system",
            "event": ev.kind,
            "reason": reason or None,
        }
    return None


def _task_activity(conn: Any, task_id: str, *, max_comments: int = 5) -> Dict[str, Any]:
    """Recent Kanban comments and latest block reason for scheduling status queries."""
    from hermes_cli import kanban_db

    comments = kanban_db.list_comments(conn, task_id)
    events = kanban_db.list_events(conn, task_id)
    recent = comments[-max_comments:] if comments else []
    block_reason: Optional[str] = None
    completion_summary: Optional[str] = None
    for ev in reversed(events):
        payload = ev.payload if isinstance(ev.payload, dict) else {}
        if block_reason is None and ev.kind == "blocked":
            reason = payload.get("reason")
            if isinstance(reason, str) and reason.strip():
                block_reason = reason.strip()
        if completion_summary is None and ev.kind == "completed":
            summary = payload.get("summary")
            if isinstance(summary, str) and summary.strip():
                completion_summary = summary.strip()
    return {
        # Legacy: latest worker block reason, even if a later event superseded it.
        "block_reason": block_reason,
        # Current cause of the blocked status (see _block_cause).
        "block_cause": _block_cause(events),
        "completion_summary": completion_summary,
        "recent_comments": [
            {
                "author": c.author,
                "body": c.body,
                "created_at": c.created_at,
            }
            for c in recent
        ],
    }


def _latest_run_summary(conn: Any, task_id: str) -> Optional[Dict[str, Any]]:
    """Full latest run handoff; task events carry only a one-line preview."""
    from hermes_cli import kanban_db

    runs = kanban_db.list_runs(conn, task_id)
    if not runs:
        return None
    run = runs[-1]
    return {
        "run_id": run.id,
        "outcome": run.outcome,
        "summary": run.summary,
        "error": run.error,
        "metadata": run.metadata,
        "worker_pid": run.worker_pid,
    }


def _enrich_task_summary(
    conn: Any,
    summary: Dict[str, Any],
    *,
    include_activity: bool,
) -> Dict[str, Any]:
    if not include_activity:
        return summary
    task_id = str(summary.get("task_id") or "").strip()
    if not task_id:
        return summary
    summary.update(_task_activity(conn, task_id))
    return summary


def _create_task(conn: Any, board: str, **kwargs: Any) -> str:
    """Hermes 0.14 selects board via connect(); newer builds may accept board= on create_task."""
    from hermes_cli import kanban_db
    import inspect

    sig = inspect.signature(kanban_db.create_task)
    if "board" in sig.parameters:
        kwargs["board"] = board
    return kanban_db.create_task(conn, **kwargs)


# EA scheduling + mail ingress boards: tasks must be created with assignee → ready (never triage).
EA_KANBAN_BOARDS = frozenset({
    "ea-scheduling",
    "ea-sched-ingress",
    "ea-mail-ingress",
    "ea-owner-reply",
    "ea-onboarding",
    "realtime-goals",
})


def _parse_parents(raw: Any) -> Optional[List[str]]:
    if raw is None:
        return None
    if isinstance(raw, str):
        parts = [p.strip() for p in raw.split(",")]
    elif isinstance(raw, list):
        parts = [str(p).strip() for p in raw]
    else:
        return None
    normalized = [p for p in parts if p]
    return normalized or None


def _optional_create_kwargs(sig_params: Any, payload: Dict[str, Any]) -> Dict[str, Any]:
    """Pass triage, scheduled_at, parents when supported by kanban_db.create_task."""
    out: Dict[str, Any] = {}
    if "triage" in sig_params and payload.get("triage") is not None:
        out["triage"] = bool(payload.get("triage"))
    scheduled_at = payload.get("scheduled_at")
    if "scheduled_at" in sig_params and scheduled_at:
        out["scheduled_at"] = str(scheduled_at).strip()
    parents = _parse_parents(payload.get("parents"))
    if "parents" in sig_params and parents:
        out["parents"] = parents
    tenant = str(payload.get("tenant") or "").strip()
    if "tenant" in sig_params and tenant:
        out["tenant"] = tenant
    created_by = str(payload.get("created_by") or "").strip()
    if "created_by" in sig_params and created_by:
        out["created_by"] = created_by
    if "goal_mode" in sig_params and payload.get("goal_mode"):
        out["goal_mode"] = True
        goal_max_turns = payload.get("goal_max_turns")
        if "goal_max_turns" in sig_params and goal_max_turns is not None:
            try:
                out["goal_max_turns"] = int(goal_max_turns)
            except (TypeError, ValueError):
                pass
    max_runtime = payload.get("max_runtime_seconds")
    if "max_runtime_seconds" in sig_params and max_runtime is not None:
        try:
            out["max_runtime_seconds"] = int(max_runtime)
        except (TypeError, ValueError):
            pass
    return out


def _find_by_idempotency(
    conn: Any,
    key: str,
    *,
    include_archived: bool = False,
) -> Optional[Any]:
    from hermes_cli import kanban_db

    archived_filter = "" if include_archived else " AND status != 'archived'"
    row = conn.execute(
        "SELECT id FROM tasks WHERE idempotency_key = ?" + archived_filter +
        " ORDER BY created_at DESC LIMIT 1",
        (key,),
    ).fetchone()
    if not row:
        return None
    return kanban_db.get_task(conn, row["id"])


def _dispatch(payload: Dict[str, Any]) -> Dict[str, Any]:
    """Run one action with the board of the payload as the current board of Hermes.

    Hermes code that does not get the board as an argument reads it with
    ``get_current_board()``: the unblock-loop breaker (``_route_block``, which the Joshu patch
    changes for EA, project, and team boards) and the Kanban hook events. Without the pin, that
    code sees board ``default`` for each action of the Kanban bridge, and a task of a project
    board that is blocked two times in a row moves to ``triage`` (change
    owner-task-single-worker). The Hermes command line, the dashboard, and the dispatcher pin the
    board in the same way.
    """
    from hermes_cli import kanban_db

    board = str(payload.get("board") or "").strip()
    scope = getattr(kanban_db, "scoped_current_board", None)
    if not board or not callable(scope):
        return _dispatch_action(payload)
    with scope(board):
        return _dispatch_action(payload)


def _dispatch_action(payload: Dict[str, Any]) -> Dict[str, Any]:
    action = str(payload.get("action") or "").strip().lower()
    if not action:
        return {"success": False, "error": "action is required"}

    from hermes_cli import kanban_db

    board = str(payload.get("board") or kanban_db.DEFAULT_BOARD).strip() or kanban_db.DEFAULT_BOARD

    if action == "ensure_board":
        slug = str(payload.get("slug") or board).strip()
        default_workdir = payload.get("default_workdir")
        board_kwargs: Dict[str, Any] = {
            "name": str(payload.get("name") or "EA Scheduling"),
            "description": str(
                payload.get("description") or "Joshu executive assistant scheduling cases"
            ),
        }
        if default_workdir:
            import inspect

            sig = inspect.signature(kanban_db.create_board)
            if "default_workdir" in sig.parameters:
                board_kwargs["default_workdir"] = str(default_workdir)
        meta = kanban_db.create_board(slug, **board_kwargs)
        kanban_db.init_db(board=slug)
        return {"success": True, "board": meta}

    if action == "find_open_by_text":
        # Search many boards in one process: one bridge call instead of one call for each board.
        text = str(payload.get("text") or "").strip()
        boards = [str(b).strip() for b in (payload.get("boards") or []) if str(b).strip()]
        statuses = [str(s).strip() for s in (payload.get("statuses") or []) if str(s).strip()]
        if not text or not statuses:
            return {"success": False, "error": "text and statuses are required"}
        marks = ",".join("?" for _ in statuses)
        # The caller lists the board folders, and an archived board keeps its folder. Hermes refuses
        # to open an archived board, so one archived board would fail the search of all boards.
        live = {str(m.get("slug") or "").strip() for m in kanban_db.list_boards(include_archived=False)}
        found: List[Dict[str, Any]] = []
        for slug in boards:
            if slug not in live:
                continue
            board_conn = _connect_board(slug)
            rows = board_conn.execute(
                f"SELECT id FROM tasks WHERE status IN ({marks}) AND instr(body, ?) > 0",
                (*statuses, text),
            ).fetchall()
            for row in rows:
                task = kanban_db.get_task(board_conn, row["id"])
                if task:
                    found.append({**_task_summary(task, include_body=True), "board": slug})
        return {"success": True, "tasks": found}

    if action == "list_tenant":
        # Owner projects: the Kanban tasks of one tenant on the boards whose slug starts with one of
        # `prefixes`, in one process, so the project block does not start one process per board.
        tenant = str(payload.get("tenant") or "").strip()
        if not tenant:
            return {"success": False, "error": "tenant is required"}
        prefixes = tuple(str(p).strip() for p in (payload.get("prefixes") or []) if str(p).strip())
        include_activity = bool(payload.get("include_activity"))
        limit = int(payload.get("limit") or 200)
        found: List[Dict[str, Any]] = []
        for meta in kanban_db.list_boards(include_archived=False):
            slug = str(meta.get("slug") or "").strip()
            if not slug or (prefixes and not slug.startswith(prefixes)):
                continue
            board_conn = _connect_board(slug)
            for task in kanban_db.list_tasks(board_conn, tenant=tenant, limit=limit):
                summary = _task_summary(task)
                if include_activity:
                    summary = _enrich_task_summary(board_conn, summary, include_activity=True)
                summary["board"] = slug
                found.append(summary)
        return {"success": True, "tasks": found}

    if action == "list_blocked":
        # Blocked tasks of all boards in one process, for the blockers of a team stand-up
        # (spec team-standup). Boards that start with `exclude_prefix` are skipped unless
        # `include_boards` names them, so one team never sees the team board of another team.
        exclude_prefix = str(payload.get("exclude_prefix") or "").strip()
        include = {str(b).strip() for b in (payload.get("include_boards") or []) if str(b).strip()}
        limit = int(payload.get("limit") or 200)
        found: List[Dict[str, Any]] = []
        for meta in kanban_db.list_boards(include_archived=False):
            slug = str(meta.get("slug") or "").strip()
            if not slug or (exclude_prefix and slug.startswith(exclude_prefix) and slug not in include):
                continue
            board_conn = _connect_board(slug)
            for task in kanban_db.list_tasks(board_conn, status="blocked", limit=limit):
                cause = _block_cause(kanban_db.list_events(board_conn, task.id))
                found.append(
                    {
                        "task_id": task.id,
                        "board": slug,
                        "title": task.title,
                        "block_kind": getattr(task, "block_kind", None),
                        "block_reason": (cause or {}).get("reason"),
                    }
                )
                if len(found) >= limit:
                    return {"success": True, "tasks": found, "truncated": True}
        return {"success": True, "tasks": found, "truncated": False}

    if action == "board_activity":
        # Change box-history-cleanup: what the morning cleanup needs from each project board,
        # in one process for all boards. A board that does not exist or that is archived comes
        # back with live false, and the bridge does not open it. With `untenanted_without_key`, a
        # finished task with no tenant and no idempotency key also counts: a task that a worker or
        # the companion made with the Kanban tool of Hermes, or an owner task from before owner
        # projects set the tenant. Mail ingress, mail tracks, and the other Joshu jobs always set an
        # idempotency key, so they stay out.
        boards = [str(b).strip() for b in (payload.get("boards") or []) if str(b).strip()]
        tenant = str(payload.get("tenant") or "").strip()
        raw_since = payload.get("finished_after")
        finished_after = int(raw_since) if raw_since is not None else None
        untenanted = bool(payload.get("untenanted_without_key"))
        report: List[Dict[str, Any]] = []
        for slug in boards:
            if not kanban_db.board_exists(slug) or kanban_db.read_board_metadata(slug).get("archived"):
                report.append({"board": slug, "live": False})
                continue
            board_conn = _connect_board(slug)
            open_count = board_conn.execute(
                "SELECT COUNT(*) FROM tasks WHERE status NOT IN ('done', 'archived')"
            ).fetchone()[0]
            times = board_conn.execute(
                "SELECT MAX(created_at), MAX(started_at), MAX(completed_at) FROM tasks"
            ).fetchone()
            event_time = board_conn.execute("SELECT MAX(created_at) FROM task_events").fetchone()[0]
            created = kanban_db.read_board_metadata(slug).get("created_at")
            stamps = [int(t) for t in (*times, event_time, created) if t is not None]
            finished: List[Dict[str, Any]] = []
            if tenant:
                whose = "(tenant = ? OR (? AND COALESCE(tenant, '') = '' AND COALESCE(idempotency_key, '') = ''))"
                rows = board_conn.execute(
                    f"SELECT id FROM tasks WHERE status = 'done' AND {whose} "
                    "AND completed_at IS NOT NULL AND completed_at > ? ORDER BY completed_at, id",
                    (tenant, 1 if untenanted else 0, finished_after if finished_after is not None else -1),
                ).fetchall()
                for row in rows:
                    task = kanban_db.get_task(board_conn, row["id"])
                    if not task:
                        continue
                    activity = _task_activity(board_conn, task.id, max_comments=1)
                    run = _latest_run_summary(board_conn, task.id) or {}
                    comments = activity.get("recent_comments") or []
                    finished.append({
                        "task_id": task.id,
                        "title": task.title,
                        "completed_at": task.completed_at,
                        "summary": run.get("summary") or activity.get("completion_summary"),
                        "metadata": run.get("metadata"),
                        "last_comment": comments[-1]["body"] if comments else None,
                    })
            report.append({
                "board": slug,
                "live": True,
                "open_tasks": int(open_count),
                "last_change_at": max(stamps) if stamps else None,
                "finished": finished,
            })
        return {"success": True, "boards": report}

    conn = _connect_board(board)

    if action == "find_by_idempotency":
        key = str(payload.get("idempotency_key") or "").strip()
        if not key:
            return {"success": False, "error": "idempotency_key is required"}
        task = _find_by_idempotency(
            conn,
            key,
            include_archived=bool(payload.get("include_archived")),
        )
        if not task:
            return {"success": True, "found": False}
        return {
            "success": True,
            "found": True,
            "task": _task_summary(task, include_body=bool(payload.get("include_body"))),
        }

    if action == "create":
        title = str(payload.get("title") or "").strip()
        if not title:
            return {"success": False, "error": "title is required"}
        body = payload.get("body")
        assignee = payload.get("assignee")
        idempotency_key = payload.get("idempotency_key")
        strict_idempotency = bool(payload.get("strict_idempotency"))
        skills = _parse_skills(payload.get("skills"))
        workspace_path = payload.get("workspace_path") or payload.get("workspace")
        workspace_kind = str(payload.get("workspace_kind") or "dir").strip()
        if workspace_kind not in ("dir", "scratch", "worktree"):
            workspace_kind = "dir"
        if workspace_kind == "dir" and not workspace_path:
            return {"success": False, "error": "workspace_path is required for dir workspace"}

        triage = bool(payload.get("triage"))
        assignee_str = str(assignee).strip() if assignee else ""
        if board in EA_KANBAN_BOARDS:
            if triage or not assignee_str:
                return {
                    "success": False,
                    "error": (
                        f"board {board} requires assignee and forbids triage creates "
                        "(EA scheduling uses ready tasks, not auto-decompose)"
                    ),
                }

        if idempotency_key:
            if strict_idempotency:
                # Hermes's general idempotency index is intentionally non-unique.
                # Realtime goals need an atomic uniqueness boundary because a
                # duplicate can repeat external work after a crash.
                with kanban_db.write_txn(conn):
                    conn.execute(
                        "CREATE UNIQUE INDEX IF NOT EXISTS "
                        "idx_joshu_realtime_goal_idempotency "
                        "ON tasks(idempotency_key) "
                        "WHERE idempotency_key LIKE 'realtime-goal:v1:%'"
                    )
            existing = _find_by_idempotency(
                conn,
                str(idempotency_key),
                include_archived=strict_idempotency,
            )
            if existing:
                status = existing.status
                if strict_idempotency:
                    return {
                        "success": True,
                        "task_id": existing.id,
                        "action_taken": "existing",
                        "task": _task_summary(existing),
                    }
                if status == "blocked":
                    kanban_db.unblock_task(conn, existing.id)
                    refreshed = kanban_db.get_task(conn, existing.id)
                    return {
                        "success": True,
                        "task_id": existing.id,
                        "action_taken": "unblocked",
                        "task": _task_summary(refreshed) if refreshed else _task_summary(existing),
                    }
                if status in ("ready", "running", "todo", "triage", "scheduled"):
                    return {
                        "success": True,
                        "task_id": existing.id,
                        "action_taken": "existing_active",
                        "task": _task_summary(existing),
                    }
                # Terminal kanban column — allow a new handler wave for still-open cases.
                if status == "done":
                    wave_key = f"{idempotency_key}-wave-{int(__import__('time').time())}"
                    idempotency_key = wave_key

        try:
            import inspect

            from hermes_cli import kanban_db as _kanban_db

            sig = inspect.signature(_kanban_db.create_task)
            extra = _optional_create_kwargs(sig.parameters, payload)
            task_id = _create_task(
                conn,
                board,
                title=title,
                body=str(body) if body is not None else None,
                assignee=assignee_str or None,
                workspace_kind=workspace_kind,
                workspace_path=str(workspace_path) if workspace_path else None,
                idempotency_key=str(idempotency_key) if idempotency_key else None,
                skills=skills,
                **extra,
            )
            parents = _parse_parents(payload.get("parents"))
            if parents and "parents" not in sig.parameters and hasattr(_kanban_db, "link_tasks"):
                for parent_id in parents:
                    _kanban_db.link_tasks(conn, parent_id, task_id)
        except ValueError as exc:
            return {"success": False, "error": str(exc)}

        task = kanban_db.get_task(conn, task_id)
        return {
            "success": True,
            "task_id": task_id,
            "action_taken": "created",
            "task": _task_summary(task) if task else {"task_id": task_id},
        }

    if action == "reopen":
        task_id = str(payload.get("task_id") or "").strip()
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        task = kanban_db.get_task(conn, task_id)
        if not task:
            return {"success": False, "error": f"task {task_id} not found"}
        status = str(task.status or "")
        if status in ("ready", "running", "todo", "blocked"):
            return {
                "success": True,
                "task_id": task_id,
                "action_taken": "already_active",
                "task": _task_summary(task),
            }
        if status != "done":
            return {
                "success": False,
                "error": f"task {task_id} cannot reopen from status {status}",
            }
        conn.execute("UPDATE tasks SET status = ? WHERE id = ?", ("ready", task_id))
        conn.commit()
        refreshed = kanban_db.get_task(conn, task_id)
        return {
            "success": True,
            "task_id": task_id,
            "action_taken": "reopened",
            "task": _task_summary(refreshed) if refreshed else {"task_id": task_id},
        }

    if action == "unblock":
        task_id = str(payload.get("task_id") or "").strip()
        idempotency_key = str(payload.get("idempotency_key") or "").strip()
        if not task_id and idempotency_key:
            found = _find_by_idempotency(conn, idempotency_key)
            if not found:
                return {"success": False, "error": "task not found for idempotency_key"}
            task_id = found.id
        if not task_id:
            return {"success": False, "error": "task_id or idempotency_key is required"}
        ok = kanban_db.unblock_task(conn, task_id)
        if not ok:
            task = kanban_db.get_task(conn, task_id)
            if task and task.status in ("ready", "running", "todo"):
                return {
                    "success": True,
                    "task_id": task_id,
                    "action_taken": "already_active",
                    "task": _task_summary(task),
                }
            return {"success": False, "error": f"could not unblock task {task_id}"}
        task = kanban_db.get_task(conn, task_id)
        return {
            "success": True,
            "task_id": task_id,
            "action_taken": "unblocked",
            "task": _task_summary(task) if task else {"task_id": task_id},
        }

    if action == "block":
        task_id = str(payload.get("task_id") or "").strip()
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        reason = str(payload.get("reason") or "blocked").strip() or "blocked"
        kind_error, kind = _payload_block_kind(kanban_db, payload)
        if kind_error:
            return {"success": False, "error": kind_error}
        block_fn = getattr(kanban_db, "block_task", None)
        if not callable(block_fn):
            return {"success": False, "error": "kanban_db.block_task not available"}
        ok = block_fn(conn, task_id, reason=reason, **({"kind": kind} if kind else {}))
        if not ok:
            task = kanban_db.get_task(conn, task_id)
            if task and task.status == "blocked":
                return {
                    "success": True,
                    "task_id": task_id,
                    "action_taken": "already_blocked",
                    "task": _task_summary(task),
                }
            return {"success": False, "error": f"could not block task {task_id}"}
        task = kanban_db.get_task(conn, task_id)
        return {
            "success": True,
            "task_id": task_id,
            "action_taken": "blocked",
            "task": _task_summary(task) if task else {"task_id": task_id},
        }

    if action == "list":
        status = payload.get("status")
        limit = payload.get("limit")
        include_body = bool(payload.get("include_body"))
        include_activity = bool(payload.get("include_activity"))
        list_kwargs: Dict[str, Any] = {
            "status": str(status) if status else None,
            "limit": int(limit) if limit is not None else 50,
        }
        tenant = str(payload.get("tenant") or "").strip()
        if tenant:
            list_kwargs["tenant"] = tenant
        tasks = kanban_db.list_tasks(conn, **list_kwargs)
        summaries = [_task_summary(t, include_body=include_body) for t in tasks]
        if include_activity:
            summaries = [_enrich_task_summary(conn, s, include_activity=True) for s in summaries]
        return {
            "success": True,
            "tasks": summaries,
        }

    if action == "archive_board":
        # Owner projects: a merged project archives its board (boards/_archived/<slug>-<ts>/).
        slug = str(payload.get("slug") or "").strip()
        if not slug:
            return {"success": False, "error": "slug is required"}
        remove_board = getattr(kanban_db, "remove_board", None)
        if not callable(remove_board):
            return {"success": False, "error": "this Hermes version cannot archive a board"}
        try:
            out = remove_board(slug, archive=True)
        except ValueError as exc:
            return {"success": False, "error": str(exc)}
        return {"success": True, "slug": slug, "result": {k: str(v) for k, v in dict(out or {}).items()}}

    if action == "notify_subscribe":
        # Owner projects: a task wakes the companion in the owner inbox chat (delivery mode "wake").
        task_id = str(payload.get("task_id") or "").strip()
        platform = str(payload.get("platform") or "").strip()
        chat_id = str(payload.get("chat_id") or "").strip()
        if not task_id or not platform or not chat_id:
            return {"success": False, "error": "task_id, platform, and chat_id are required"}
        from hermes_cli import kanban_db_notify as kbn

        sub_kwargs: Dict[str, Any] = {"task_id": task_id, "platform": platform, "chat_id": chat_id}
        for key in ("thread_id", "user_id", "chat_type", "delivery_mode"):
            value = str(payload.get(key) or "").strip()
            if value:
                sub_kwargs[key] = value
        kbn.add_notify_sub(conn, **sub_kwargs)
        return {"success": True, "task_id": task_id, "subscription": sub_kwargs}

    if action == "reclaim":
        # Stop the worker of a running task and put the task back to ready. The next worker run reads
        # every comment of the task, so a detail of the owner reaches the work.
        task_id = str(payload.get("task_id") or "").strip()
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        reason = str(payload.get("reason") or "").strip() or None
        reclaimed = bool(kanban_db.reclaim_task(conn, task_id, reason=reason))
        task = kanban_db.get_task(conn, task_id)
        return {
            "success": True,
            "task_id": task_id,
            "reclaimed": reclaimed,
            "task": _task_summary(task) if task else {"task_id": task_id},
        }

    if action == "show":
        task_id = str(payload.get("task_id") or "").strip()
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        task = kanban_db.get_task(conn, task_id)
        if not task:
            return {"success": False, "error": f"task {task_id} not found"}
        summary = _task_summary(task, include_body=True)
        if bool(payload.get("include_activity")):
            summary = _enrich_task_summary(conn, summary, include_activity=True)
        if bool(payload.get("include_run")):
            summary["latest_run"] = _latest_run_summary(conn, task_id)
        return {"success": True, "task": summary}

    if action == "comment":
        task_id = str(payload.get("task_id") or "").strip()
        body = payload.get("body")
        author = str(payload.get("author") or "joshu").strip() or "joshu"
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        if not body or not str(body).strip():
            return {"success": False, "error": "body is required"}
        cid = kanban_db.add_comment(conn, task_id, author=author, body=str(body))
        return {"success": True, "task_id": task_id, "comment_id": cid}

    if action == "update_block_reason":
        # Rewrite block_reason on an already-blocked task without unblock→ready
        # (which would race the dispatcher). Appends a new "blocked" event —
        # list APIs read the latest blocked event's reason.
        task_id = str(payload.get("task_id") or "").strip()
        reason = str(payload.get("reason") or "").strip()
        comment = payload.get("comment")
        author = str(payload.get("author") or "joshu").strip() or "joshu"
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        if not reason:
            return {"success": False, "error": "reason is required"}
        # The block kind changes only when the payload has key "kind".
        # A null "kind" clears the block kind.
        set_kind = "kind" in payload
        kind_error, kind = _payload_block_kind(kanban_db, payload)
        if kind_error:
            return {"success": False, "error": kind_error}
        task = kanban_db.get_task(conn, task_id)
        if not task:
            return {"success": False, "error": f"task {task_id} not found"}
        status = str(task.status or "")
        if status == "done":
            return {
                "success": False,
                "error": f"task {task_id} is done — refuse to rewrite block reason",
            }
        if status in ("ready", "running", "todo"):
            ok = kanban_db.block_task(
                conn, task_id, reason=reason, **({"kind": kind} if kind else {})
            )
            if not ok:
                return {"success": False, "error": f"could not block task {task_id}"}
        elif status == "blocked":
            append_fn = getattr(kanban_db, "_append_event", None)
            write_txn = getattr(kanban_db, "write_txn", None)
            if not callable(append_fn) or not callable(write_txn):
                return {
                    "success": False,
                    "error": "kanban_db._append_event/write_txn not available",
                }
            # Every "blocked" event that this bridge writes has key "kind", so that
            # action clear_stale_block_kinds can find the events of earlier versions.
            event_kind = kind if set_kind else getattr(task, "block_kind", None)
            with write_txn(conn):
                append_fn(conn, task_id, "blocked", {"reason": reason, "kind": event_kind})
                if set_kind:
                    conn.execute(
                        "UPDATE tasks SET block_kind = ? WHERE id = ?",
                        (kind, task_id),
                    )
        else:
            return {
                "success": False,
                "error": f"unsupported status {status!r} for update_block_reason",
            }
        comment_id = None
        if comment is not None and str(comment).strip():
            comment_id = kanban_db.add_comment(conn, task_id, author=author, body=str(comment).strip())
        refreshed = kanban_db.get_task(conn, task_id)
        summary = _task_summary(refreshed) if refreshed else {"task_id": task_id}
        summary = _enrich_task_summary(conn, summary, include_activity=True)
        return {
            "success": True,
            "task_id": task_id,
            "action_taken": "block_reason_updated",
            "comment_id": comment_id,
            "task": summary,
        }

    if action == "clear_stale_block_kinds":
        # Repair for change proactive-clarify-hardening. An earlier version of
        # update_block_reason wrote "blocked" events without key "kind" and did not
        # change the block kind of the task. When the newest "blocked" event of a
        # blocked task has no key "kind", the block kind of the task is stale.
        # Every "blocked" event that Hermes or this bridge writes now has key "kind",
        # so this action is safe to run more than once.
        append_fn = getattr(kanban_db, "_append_event", None)
        write_txn = getattr(kanban_db, "write_txn", None)
        if not callable(append_fn) or not callable(write_txn):
            return {"success": False, "error": "kanban_db._append_event/write_txn not available"}
        cleared: List[str] = []
        rows = conn.execute(
            "SELECT id FROM tasks WHERE status = 'blocked' AND block_kind IS NOT NULL"
        ).fetchall()
        for row in rows:
            task_id = str(row[0])
            blocked = [e for e in kanban_db.list_events(conn, task_id) if e.kind == "blocked"]
            if not blocked:
                continue
            newest = blocked[-1].payload if isinstance(blocked[-1].payload, dict) else {}
            if "kind" in newest:
                continue
            with write_txn(conn):
                conn.execute(
                    "UPDATE tasks SET block_kind = NULL WHERE id = ? AND status = 'blocked'",
                    (task_id,),
                )
                append_fn(
                    conn,
                    task_id,
                    "block_kind_cleared",
                    {"reason": "stale block kind from an earlier block reason rewrite"},
                )
            cleared.append(task_id)
        return {"success": True, "board": board, "cleared": cleared}

    if action == "archive_stale_blocked":
        # Ingress sweep (change stale-ingress-sweep). Archives each stale ingress task:
        # a blocked task without block kind needs_input and without an event for
        # max_age_seconds. Returns task ids only, never titles or bodies.
        if board != "ea-mail-ingress":
            return {"success": False, "error": "archive_stale_blocked is allowed only on board ea-mail-ingress"}
        try:
            max_age = int(payload.get("max_age_seconds"))
            limit = int(payload.get("limit", 100))
        except (TypeError, ValueError):
            return {"success": False, "error": "max_age_seconds and limit must be integers"}
        if max_age <= 0 or limit <= 0:
            return {"success": False, "error": "max_age_seconds and limit must be above 0"}
        import time

        cutoff = int(time.time()) - max_age
        # The newest task event is the last sign of life. Without any event, use created_at.
        stale = [
            str(row[0])
            for row in conn.execute(
                "SELECT t.id FROM tasks t"
                " WHERE t.status = 'blocked'"
                "   AND (t.block_kind IS NULL OR t.block_kind != 'needs_input')"
                "   AND t.worker_pid IS NULL"
                "   AND COALESCE((SELECT MAX(e.created_at) FROM task_events e WHERE e.task_id = t.id),"
                "                t.created_at) < ?"
                " ORDER BY COALESCE((SELECT MAX(e.created_at) FROM task_events e WHERE e.task_id = t.id),"
                "                   t.created_at)",
                (cutoff,),
            ).fetchall()
        ]
        archived: List[str] = []
        for task_id in stale[:limit]:
            kanban_db.add_comment(
                conn,
                task_id,
                author="joshu-ingress-sweep",
                body=(
                    "Archived by the ingress sweep, not by the owner: the task was blocked "
                    f"and had no event for {max_age // 3600} hours."
                ),
            )
            if kanban_db.archive_task(conn, task_id):
                archived.append(task_id)
        return {
            "success": True,
            "board": board,
            "archived": archived,
            "remaining": len(stale) - len(archived),
        }

    if action == "append_body":
        task_id = str(payload.get("task_id") or "").strip()
        append = payload.get("append")
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        if append is None or not str(append).strip():
            return {"success": False, "error": "append is required"}
        task = kanban_db.get_task(conn, task_id)
        if not task:
            return {"success": False, "error": f"task {task_id} not found"}
        new_body = f"{(task.body or '').rstrip()}\n{str(append).strip()}\n"
        if hasattr(kanban_db, "update_task"):
            kanban_db.update_task(conn, task_id, body=new_body)
        else:
            conn.execute("UPDATE tasks SET body = ? WHERE id = ?", (new_body, task_id))
            conn.commit()
        refreshed = kanban_db.get_task(conn, task_id)
        return {
            "success": True,
            "task_id": task_id,
            "task": _task_summary(refreshed, include_body=True) if refreshed else {"task_id": task_id},
        }

    if action == "set_skills":
        # Replace the preloaded skills of a task (change mail-worker-skills): a track
        # created before the split of ea-playbook gets the mail track skills.
        task_id = str(payload.get("task_id") or "").strip()
        skills = _parse_skills(payload.get("skills"))
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        if not skills:
            return {"success": False, "error": "skills is required"}
        task = kanban_db.get_task(conn, task_id)
        if not task:
            return {"success": False, "error": f"task {task_id} not found"}
        conn.execute("UPDATE tasks SET skills = ? WHERE id = ?", (json.dumps(skills), task_id))
        conn.commit()
        refreshed = kanban_db.get_task(conn, task_id)
        return {
            "success": True,
            "task_id": task_id,
            "task": _task_summary(refreshed) if refreshed else {"task_id": task_id},
        }

    if action == "set_body":
        # Replace the body of a setup card when the how-to of its setup step changed
        # (change owner-setup-board). Only the setup board allows it: on other boards
        # the body holds the history of the task (for example the handoffs of a track).
        if board != "ea-onboarding":
            return {"success": False, "error": "set_body is allowed only on board ea-onboarding"}
        task_id = str(payload.get("task_id") or "").strip()
        body = payload.get("body")
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        if body is None or not str(body).strip():
            return {"success": False, "error": "body is required"}
        task = kanban_db.get_task(conn, task_id)
        if not task:
            return {"success": False, "error": f"task {task_id} not found"}
        new_body = f"{str(body).strip()}\n"
        if hasattr(kanban_db, "update_task"):
            kanban_db.update_task(conn, task_id, body=new_body)
        else:
            conn.execute("UPDATE tasks SET body = ? WHERE id = ?", (new_body, task_id))
            conn.commit()
        refreshed = kanban_db.get_task(conn, task_id)
        return {
            "success": True,
            "task_id": task_id,
            "task": _task_summary(refreshed, include_body=True) if refreshed else {"task_id": task_id},
        }

    if action == "complete":
        task_id = str(payload.get("task_id") or "").strip()
        comment = payload.get("comment")
        author = str(payload.get("author") or "joshu").strip() or "joshu"
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        if comment is None or not str(comment).strip():
            return {"success": False, "error": "comment is required for complete (audit trail)"}
        task = kanban_db.get_task(conn, task_id)
        if not task:
            return {"success": False, "error": f"task {task_id} not found"}
        if str(task.status or "") == "done":
            return {
                "success": True,
                "task_id": task_id,
                "action_taken": "already_done",
                "task": _task_summary(task),
            }
        complete_fn = getattr(kanban_db, "complete_task", None)
        if callable(complete_fn):
            # Joshu closes the task on purpose (an owner or a handoff decision). Hermes v0.23
            # refuses to close a task whose worker is alive without force (its dispatcher then
            # ends that worker, spec kanban-worker-stop), and refuses a completion with no
            # summary, so the audit comment is the summary (change hermes-v0234-upgrade).
            ok = complete_fn(conn, task_id, summary=str(comment).strip(), force=True)
        else:
            conn.execute("UPDATE tasks SET status = ? WHERE id = ?", ("done", task_id))
            conn.commit()
            ok = True
        if not ok:
            return {"success": False, "error": f"could not complete task {task_id}"}
        comment_id = kanban_db.add_comment(conn, task_id, author=author, body=str(comment).strip())
        refreshed = kanban_db.get_task(conn, task_id)
        return {
            "success": True,
            "task_id": task_id,
            "action_taken": "completed",
            "comment_id": comment_id,
            "task": _task_summary(refreshed) if refreshed else {"task_id": task_id},
        }

    if action == "cancel":
        # Archive prevents future dispatch. If a worker is active, terminate the
        # worker first; archive alone closes its DB run but does not stop it.
        import signal
        import time

        task_id = str(payload.get("task_id") or "").strip()
        reason = str(payload.get("reason") or "Owner cancelled").strip()
        if not task_id:
            return {"success": False, "error": "task_id is required"}
        task = kanban_db.get_task(conn, task_id)
        if not task:
            return {"success": False, "error": f"task {task_id} not found"}
        if str(task.status or "") == "archived":
            return {
                "success": True,
                "task_id": task_id,
                "action_taken": "already_cancelled",
                "task": _task_summary(task),
            }

        worker_pid = getattr(task, "worker_pid", None)
        terminated = False
        if worker_pid and int(worker_pid) > 0:
            pid = int(worker_pid)
            pid_alive = getattr(kanban_db, "_pid_alive", None)
            alive = bool(pid_alive(pid)) if callable(pid_alive) else True
            if alive and sys.platform == "linux":
                try:
                    environ = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
                    expected = f"HERMES_KANBAN_TASK={task_id}".encode("utf-8")
                    if expected not in environ:
                        return {
                            "success": False,
                            "error": f"worker pid {pid} does not belong to task {task_id}",
                        }
                except FileNotFoundError:
                    alive = False
                except (PermissionError, OSError) as exc:
                    return {
                        "success": False,
                        "error": f"cannot verify worker pid {pid}: {exc}",
                    }

            if alive:
                try:
                    # Dispatcher starts workers in their own session. Kill the
                    # process group so browser/tool children cannot outlive cancel.
                    os.killpg(pid, signal.SIGTERM)
                    terminated = True
                except ProcessLookupError:
                    alive = False
                except (PermissionError, OSError) as exc:
                    return {
                        "success": False,
                        "error": f"could not terminate worker pid {pid}: {exc}",
                    }
                for _ in range(20):
                    alive = bool(pid_alive(pid)) if callable(pid_alive) else False
                    if not alive:
                        break
                    time.sleep(0.1)
                if alive:
                    try:
                        os.killpg(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        alive = False
                    except (PermissionError, OSError) as exc:
                        return {
                            "success": False,
                            "error": f"could not kill worker pid {pid}: {exc}",
                        }
                    for _ in range(10):
                        alive = bool(pid_alive(pid)) if callable(pid_alive) else False
                        if not alive:
                            break
                        time.sleep(0.1)
                if alive:
                    return {
                        "success": False,
                        "error": f"worker pid {pid} remained alive after SIGKILL",
                    }

        kanban_db.add_comment(
            conn,
            task_id,
            author="joshu-realtime-goals",
            body=f"Cancelled by owner: {reason[:500]}",
        )
        archived = kanban_db.archive_task(conn, task_id)
        refreshed = kanban_db.get_task(conn, task_id)
        # Drop pending browser handoffs tied to this task so cloud idle stop can run.
        try:
            import urllib.request

            base = os.environ.get("JOSHU_CONNECTORS_API_BASE", "http://127.0.0.1:8788/joshu").strip().rstrip("/")
            req = urllib.request.Request(
                f"{base}/api/browser-handoff/cancel-by-kanban-task",
                data=json.dumps({"task_id": task_id}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            urllib.request.urlopen(req, timeout=5)
        except Exception:
            pass
        return {
            "success": bool(archived),
            "task_id": task_id,
            "action_taken": "cancelled" if archived else "cancel_failed",
            "worker_terminated": terminated,
            "task": _task_summary(refreshed) if refreshed else {"task_id": task_id},
        }

    return {"success": False, "error": f"unknown action: {action}"}


def main() -> int:
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            _fail("empty request body")
            return 1
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            _fail("request body must be a JSON object")
            return 1
        result = _dispatch(payload)
        _respond(result)
        return 0 if result.get("success") else 1
    except json.JSONDecodeError as exc:
        _fail(f"invalid JSON: {exc}")
        return 1
    except Exception as exc:  # noqa: BLE001
        _fail(str(exc))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
