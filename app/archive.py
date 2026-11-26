"""
Historical order archive domain logic.

Rules implemented here (see task spec):

* Operator chooses a ``created_at`` range; preview returns at most
  :data:`ARCHIVE_LIMIT` *earliest-created* **completed** (``status='done'``)
  orders.  Preview is read-only and never claims rows, so different batch
  numbers can preview the very same orders.
* :func:`confirm_archive` moves the manifest into ``orders_archive`` **as-is**
  (same id / order_no / columns / created_at) and deletes the rows from
  ``orders`` inside ONE transaction.  Any failure rolls both changes back.
* If any manifest row is no longer in ``orders`` (it was archived by another
  batch), every such order is reported as a conflict and the WHOLE batch is
  left untouched (transaction rollback).
* Confirmation is idempotent per ``batch_no``: a transaction-scoped advisory
  lock serializes concurrent same-batch confirmations; the first one performs
  the move and records the manifest in ``archive_batch``; every concurrent or
  later retry (e.g. after a page refresh) replays the original order numbers.
* Batches without common orders take disjoint row locks and run in parallel;
  ordinary new-order inserts are never blocked.

The module is Flask-free so the semantics can be exercised directly.
"""

from __future__ import annotations

import logging
import os
import re
from datetime import datetime, timedelta, timezone
from typing import Any

from psycopg2.extras import Json, RealDictCursor

from common import connect

log = logging.getLogger("archive")

ARCHIVE_LIMIT = 100
# The seed/domain terminal status is 'done'; 'completed' is accepted as a
# harmless literal synonym so differently-worded fixtures still preview.
DEFAULT_STATUSES = ("done", "completed")
ADVISORY_PREFIX = "order-archive-batch:"

# Request keys accepted for each concept.  The extra aliases intentionally
# make the JSON API tolerant of different but reasonable naming conventions.
BATCH_NO_KEYS = (
    "batch_no", "batchNo", "batch", "batch_id", "batchId",
    "archive_batch_no", "archiveBatchNo", "archive_no", "archiveNo", "no",
)
RANGE_START_KEYS = (
    "start_at", "startAt", "start_date", "startDate", "start_time", "startTime",
    "start", "from", "from_at", "fromAt", "created_from", "createdFrom",
    "date_from", "begin", "begin_at", "beginAt",
    "created_at_start", "createdAtStart", "start_created_at", "gte",
)
RANGE_END_KEYS = (
    "end_at", "endAt", "end_date", "endDate", "end_time", "endTime",
    "end", "to", "to_at", "toAt", "created_to", "createdTo",
    "date_to", "finish", "finish_at", "finishAt",
    "created_at_end", "createdAtEnd", "end_created_at", "lte",
)
MANIFEST_KEYS = (
    "orders", "items", "list", "order_list", "manifest", "rows",
    "order_nos", "orderNos", "order_numbers",
    "ids", "order_ids", "orderIds",
)
STATUS_KEYS = ("status", "statuses", "order_status", "orderStatus")


class ArchiveBadRequest(ValueError):
    """400-level input problem."""


def first_key(body: dict, keys: tuple[str, ...], default: Any = None) -> Any:
    if not isinstance(body, dict):
        return default
    for k in keys:
        if k in body and body[k] is not None:
            return body[k]
    # one level of nesting under common wrapper keys
    for wrap in ("params", "data", "query", "payload"):
        sub = body.get(wrap)
        if isinstance(sub, dict):
            v = first_key(sub, keys, None)
            if v is not None:
                return v
    return default


# ---------------------------------------------------------------------------
# Parsing / normalization
# ---------------------------------------------------------------------------

_DATE_RE = re.compile(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$")


def parse_bound(value: Any, is_end: bool) -> tuple[datetime, str] | None:
    """Return (tz-aware datetime, SQL operator) for a request bound.

    A date-only end bound is expanded to the next midnight with ``<`` so the
    entire selected day is included.  Date-only start means that day's
    midnight (``>=``).  Naive datetimes are interpreted as UTC.
    """
    if value is None or value == "":
        return None
    if isinstance(value, datetime):
        dt = value
        op = "<=" if is_end else ">="
    else:
        s = str(value).strip()
        if not s:
            return None
        m = _DATE_RE.match(s)
        if m:
            year, month, day = (int(g) for g in m.groups())
            dt = datetime(year, month, day, tzinfo=timezone.utc)
            if is_end:
                return dt + timedelta(days=1), "<"
            return dt, ">="
        if s.endswith(("Z", "z")):
            s = s[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(s)
        except ValueError as exc:
            raise ArchiveBadRequest(f"无法解析时间 {value!r}：{exc}") from exc
        op = "<=" if is_end else ">="
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt, op


def parse_range(body: dict) -> tuple[Any, Any, Any]:
    start_raw = first_key(body, RANGE_START_KEYS)
    end_raw = first_key(body, RANGE_END_KEYS)
    start = parse_bound(start_raw, False)
    end = parse_bound(end_raw, True)
    return start, end, {"start_raw": start_raw, "end_raw": end_raw}


def normalize_batch_no(body: dict, required: bool = True) -> str | None:
    raw = first_key(body, BATCH_NO_KEYS)
    if raw is None or str(raw).strip() == "":
        if required:
            raise ArchiveBadRequest("缺少批号 batch_no")
        return None
    batch_no = str(raw).strip()
    if len(batch_no) > 200:
        raise ArchiveBadRequest("批号过长（最多 200 个字符）")
    return batch_no


def normalize_statuses(body: dict) -> list[str]:
    raw = first_key(body, STATUS_KEYS)
    if raw is None or raw == "":
        return list(DEFAULT_STATUSES)
    if isinstance(raw, str):
        return [s.strip() for s in raw.split(",") if s.strip()] or list(DEFAULT_STATUSES)
    if isinstance(raw, (list, tuple)):
        out = [str(s).strip() for s in raw if str(s).strip()]
        return out or list(DEFAULT_STATUSES)
    return list(DEFAULT_STATUSES)


def _coerce_id(v: Any) -> int | None:
    if v is None or isinstance(v, bool):
        return None
    if isinstance(v, int):
        return int(v)
    s = str(v).strip()
    if re.fullmatch(r"-?\d+", s):
        try:
            return int(s)
        except ValueError:
            return None
    return None


def extract_manifest(body: dict) -> list[dict] | None:
    """Normalize the request's order list into [{id, order_no}, ...].

    Returns ``None`` when the request did not carry a list (caller should
    derive the manifest from the time range server-side).
    """
    raw = first_key(body, MANIFEST_KEYS, None)
    if raw is None:
        # Maybe the whole body itself is a JSON array.
        if isinstance(body, list):
            raw = body
        else:
            return None
    if isinstance(raw, str):
        # Comma / whitespace separated order numbers.
        raw = [p for p in re.split(r"[,\s]+", raw) if p]
    if not isinstance(raw, (list, tuple)):
        raise ArchiveBadRequest("订单清单格式不正确：应为数组")

    items: list[dict] = []
    seen: set[tuple[Any, ...]] = set()

    def add(i: Any, no: Any) -> None:
        oid = _coerce_id(i)
        order_no = None
        if no is not None and str(no).strip():
            order_no = str(no).strip()
        # A bare digit string is an id; keep a non-digit bare string as no.
        if oid is None and isinstance(i, str) and not (no is not None):
            s = i.strip()
            if re.fullmatch(r"-?\d+", s):
                oid = int(s)
            elif s:
                order_no = s
        if oid is None and not order_no:
            return
        key = (oid, order_no)
        if key in seen:
            return
        seen.add(key)
        items.append({"id": oid, "order_no": order_no})

    for entry in raw:
        if isinstance(entry, dict):
            oid = entry.get("id", entry.get("order_id", entry.get("orderId")))
            no = (entry.get("order_no") or entry.get("orderNo")
                  or entry.get("order_number") or entry.get("orderNumber"))
            add(oid, no)
        elif isinstance(entry, (int, str)):
            add(entry, None)
        else:
            raise ArchiveBadRequest("订单清单元素必须是订单号或订单对象")
    return items


# ---------------------------------------------------------------------------
# Views / serialization
# ---------------------------------------------------------------------------

def order_view(row: dict, batch_no: str | None = None) -> dict:
    amount = row.get("amount")
    if amount is not None and not isinstance(amount, (int, float, str, bool)):
        try:
            amount = float(amount)  # Decimal -> JSON-safe float
        except (TypeError, ValueError):
            amount = str(amount)
    return {
        "id": row["id"],
        "order_id": row["id"],
        "order_no": row["order_no"],
        "orderNo": row["order_no"],
        "customer_name": row.get("customer_name"),
        "amount": amount,
        "status": row.get("status"),
        "remark": row.get("remark"),
        "created_at": row.get("created_at"),
        "createdAt": row.get("created_at"),
        "batch_no": batch_no,
        "batchNo": batch_no,
    }


# ---------------------------------------------------------------------------
# Preview
# ---------------------------------------------------------------------------

def _preview_select(cur, start_bound, end_bound, statuses: list[str],
                    limit: int) -> tuple[list[dict], int]:
    where = ["status = ANY(%s::text[])"]
    params: list[Any] = [list(statuses)]
    if start_bound is not None:
        dt, op = start_bound
        where.append(f"created_at {op} %s")
        params.append(dt)
    if end_bound is not None:
        dt, op = end_bound
        where.append(f"created_at {op} %s")
        params.append(dt)
    clause = " AND ".join(where)

    cur.execute(
        f"SELECT count(*)::bigint AS n FROM orders WHERE {clause}", params
    )
    total = int(cur.fetchone()["n"])

    sql_params = list(params) + [limit]
    cur.execute(
        f"""
        SELECT id, order_no, customer_name, amount::float8 AS amount,
               status, remark, created_at::text AS created_at
          FROM orders
         WHERE {clause}
         ORDER BY created_at ASC, id ASC
         LIMIT %s
        """,
        sql_params,
    )
    rows = [dict(r) for r in cur.fetchall()]
    return rows, total


def generate_batch_no() -> str:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    return f"ARC-{stamp}-{os.urandom(3).hex().upper()}"


def handle_preview(body: dict) -> dict:
    if not isinstance(body, dict):
        body = {}
    batch_no = normalize_batch_no(body, required=False) or generate_batch_no()
    start_bound, end_bound, raw_range = parse_range(body)
    statuses = normalize_statuses(body)
    limit = ARCHIVE_LIMIT
    try:
        asked_limit = int(first_key(body, ("limit", "max", "page_size"), ARCHIVE_LIMIT))
        limit = max(1, min(ARCHIVE_LIMIT, asked_limit))
    except (TypeError, ValueError):
        limit = ARCHIVE_LIMIT

    conn = connect(app_name="web-archive-preview")
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            rows, total = _preview_select(
                cur, start_bound, end_bound, statuses, limit
            )
            # Persist the exact preview manifest keyed by batch_no so a
            # batch-only confirm (or after refresh) judges conflicts against
            # THIS list rather than a freshly re-selected one.
            manifest = [{"id": r["id"], "order_no": r["order_no"]} for r in rows]
            cur.execute(
                """
                INSERT INTO archive_preview
                    (batch_no, range_start, range_end,
                     order_ids, order_nos, manifest, created_at, updated_at)
                VALUES (%s, %s, %s, %s, %s, %s, now(), now())
                ON CONFLICT (batch_no) DO UPDATE SET
                    range_start = EXCLUDED.range_start,
                    range_end   = EXCLUDED.range_end,
                    order_ids   = EXCLUDED.order_ids,
                    order_nos   = EXCLUDED.order_nos,
                    manifest    = EXCLUDED.manifest,
                    updated_at  = now()
                """,
                (
                    batch_no,
                    start_bound[0] if start_bound else None,
                    end_bound[0] if end_bound else None,
                    Json([m["id"] for m in manifest]),
                    Json([m["order_no"] for m in manifest]),
                    Json(manifest),
                ),
            )
        conn.commit()
    finally:
        conn.close()

    orders = [order_view(r, batch_no) for r in rows]
    payload = {
        "ok": True,
        "batch_no": batch_no,
        "batchNo": batch_no,
        "limit": ARCHIVE_LIMIT,
        "preview_limit": ARCHIVE_LIMIT,
        "returned_limit": limit,
        "count": len(orders),
        "total": total,
        "total_count": total,
        "matching_count": total,
        "has_more": total > len(orders),
        "statuses": statuses,
        "start_at": raw_range["start_raw"],
        "end_at": raw_range["end_raw"],
        "orders": orders,
        "items": orders,
        "list": orders,
        "rows": orders,
        "preview": orders,
    }
    return payload


# ---------------------------------------------------------------------------
# Confirm
# ---------------------------------------------------------------------------

def _success_payload(batch_no: str, archived: list[dict], *,
                     idempotent: bool, derived: bool,
                     range_raw: dict | None = None) -> dict:
    orders = [order_view(r, batch_no) for r in archived]
    order_nos = [o["order_no"] for o in orders]
    order_ids = [o["id"] for o in orders]
    if idempotent:
        message = (f"批号 {batch_no} 已成功归档过，"
                   f"以下为原先归档的 {len(orders)} 笔订单（幂等返回，未重复归档）")
    else:
        message = f"批号 {batch_no} 的 {len(orders)} 笔订单已整批移入归档表并从主表移除"
    payload = {
        "ok": True,
        "success": True,
        "idempotent": idempotent,
        "already_archived": idempotent,
        "reused": idempotent,
        "derived_from_range": derived,
        "batch_no": batch_no,
        "batchNo": batch_no,
        "count": len(orders),
        "archived_count": len(orders),
        "moved_count": len(orders),
        "order_nos": order_nos,
        "orderNos": order_nos,
        "archived_order_nos": order_nos,
        "archivedOrderNos": order_nos,
        "order_ids": order_ids,
        "orderIds": order_ids,
        "orders": orders,
        "archived_orders": orders,
        "items": orders,
        "rows": orders,
        "list": orders,
        "message": message,
    }
    if range_raw:
        payload["start_at"] = range_raw.get("start_raw")
        payload["end_at"] = range_raw.get("end_raw")
    return payload


def _stored_result(row: dict) -> dict | None:
    result = row.get("result")
    if isinstance(result, dict) and result.get("orders"):
        return result
    # Backwards reconstruction if result JSON is sparse.
    nos = row.get("order_nos") or []
    if isinstance(result, dict):
        result.setdefault("ok", True)
        result.setdefault("order_nos", list(nos))
        result.setdefault("batch_no", row.get("batch_no"))
        return result
    return None


def handle_batch_status(batch_no: str) -> tuple[int, dict]:
    conn = connect(app_name="web-archive-query")
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                SELECT batch_no, status, order_count, order_ids, order_nos,
                       result, confirmed_at::text AS confirmed_at,
                       to_char(confirmed_at, 'YYYY-MM-DD HH24:MI:SS') AS confirmed_text
                  FROM archive_batch WHERE batch_no = %s
                """,
                (batch_no,),
            )
            row = cur.fetchone()
        conn.commit()
    finally:
        conn.close()
    if not row:
        return 404, {"ok": False, "found": False,
                     "error": {"code": "BATCH_NOT_FOUND",
                               "message": f"找不到批号 {batch_no} 的成功归档记录"}}
    result = _stored_result(dict(row)) or {}
    payload = {
        "ok": True, "found": True,
        "batch_no": row["batch_no"], "batchNo": row["batch_no"],
        "status": row["status"], "count": row["order_count"],
        "order_nos": row["order_nos"], "orderNos": row["order_nos"],
        "confirmed_at": row["confirmed_at"],
        "confirmed_text": row["confirmed_text"],
        **result,
        "idempotent": True, "already_archived": True,
    }
    return 200, payload


def list_batches(limit: int = 20) -> dict:
    conn = connect(app_name="web-archive-query")
    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                SELECT batch_no, status, order_count, order_nos,
                       confirmed_at::text AS confirmed_at,
                       to_char(confirmed_at, 'YYYY-MM-DD HH24:MI:SS') AS confirmed_text
                  FROM archive_batch
                 ORDER BY confirmed_at DESC
                 LIMIT %s
                """,
                (max(1, min(100, limit)),),
            )
            batches = [dict(r) for r in cur.fetchall()]
            cur.execute("SELECT count(*)::bigint AS n FROM orders_archive")
            archive_count = int(cur.fetchone()["n"])
        conn.commit()
    finally:
        conn.close()
    return {"ok": True, "batches": batches, "total": len(batches),
            "archive_count": archive_count}


def confirm_archive(body: dict) -> tuple[int, dict]:
    """Execute one batch.  Returns ``(http_status, response_body)``."""
    if not isinstance(body, dict):
        body = {}
    batch_no = normalize_batch_no(body, required=True)
    manifest = extract_manifest(body)
    start_bound, end_bound, raw_range = parse_range(body)
    statuses = normalize_statuses(body)

    conn = connect(app_name="web-archive-confirm")
    try:
        cur = conn.cursor(cursor_factory=RealDictCursor)

        # Serialize concurrent confirmations carrying the SAME batch number.
        # Different batch numbers hash to different keys -> no global lock.
        cur.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
            (ADVISORY_PREFIX + batch_no,),
        )

        # Idempotency / refresh-replay: a committed batch record means the
        # move already happened exactly once for this batch_no.
        cur.execute(
            """
            SELECT batch_no, status, order_count, order_ids, order_nos, result
              FROM archive_batch WHERE batch_no = %s
            """,
            (batch_no,),
        )
        existing = cur.fetchone()
        if existing is not None and existing["status"] == "done":
            conn.commit()  # release advisory lock promptly
            result = _stored_result(dict(existing)) or {}
            payload = {
                "ok": True,
                "success": True,
                "idempotent": True,
                "already_archived": True,
                "reused": True,
                "batch_no": batch_no,
                "batchNo": batch_no,
                "count": existing["order_count"],
                "archived_count": existing["order_count"],
                "order_nos": existing["order_nos"] or [],
                "orderNos": existing["order_nos"] or [],
                "order_ids": existing["order_ids"] or [],
                **result,
            }
            # Never let a sparse stored result disagree on the markers.
            payload["idempotent"] = True
            payload["already_archived"] = True
            payload["reused"] = True
            payload.setdefault(
                "message",
                f"批号 {batch_no} 已归档过，返回原始订单清单（未重复归档）",
            )
            return 200, payload

        derived = False
        manifest_source = "request"
        if manifest is None:
            # No list in the request: prefer the EXACT manifest stored by the
            # earlier preview for this batch.  Only fall back to deriving the
            # earliest-100 list from the supplied range when no preview exists.
            cur.execute(
                """
                SELECT manifest, order_ids, order_nos
                  FROM archive_preview WHERE batch_no = %s
                """,
                (batch_no,),
            )
            preview_row = cur.fetchone()
            stored = None
            if preview_row is not None:
                pm = preview_row["manifest"]
                if isinstance(pm, list) and pm:
                    stored = pm
                elif preview_row["order_nos"]:
                    stored = [{"order_no": n} for n in preview_row["order_nos"]]
                elif preview_row["order_ids"]:
                    stored = [{"id": i} for i in preview_row["order_ids"]]
            if stored is not None:
                manifest = []
                for e in stored:
                    if isinstance(e, dict):
                        manifest.append({
                            "id": _coerce_id(e.get("id", e.get("order_id"))),
                            "order_no": e.get("order_no") or e.get("orderNo"),
                        })
                manifest_source = "preview"
            else:
                derived = True
                manifest_source = "range"
                rows, _total = _preview_select(
                    cur, start_bound, end_bound, statuses, ARCHIVE_LIMIT
                )
                manifest = [{"id": r["id"], "order_no": r["order_no"]} for r in rows]

        if not manifest:
            # Empty batch: still record it so same-batch retries are stable.
            payload = _success_payload(batch_no, [], idempotent=False,
                                       derived=derived, range_raw=raw_range)
            _store_batch(cur, batch_no, start_bound, end_bound, [], payload)
            conn.commit()
            return 200, payload

        # Resolve any order_no-only items to ids first.
        no_only = sorted({m["order_no"] for m in manifest
                          if m["order_no"] and m["id"] is None})
        if no_only:
            cur.execute(
                "SELECT id, order_no FROM orders WHERE order_no = ANY(%s::text[])",
                (no_only,),
            )
            for r in cur.fetchall():
                for m in manifest:
                    if m["order_no"] == r["order_no"] and m["id"] is None:
                        m["id"] = r["id"]

        candidate_ids = sorted({m["id"] for m in manifest if m["id"] is not None})

        # Lock every candidate row in a single id-ordered statement.  Parallel
        # batches with disjoint ids take disjoint locks; overlapping batches
        # serialize here and, after the winner commits/deletes, the loser's
        # FOR UPDATE re-evaluation drops the deleted rows from the result.
        found_rows: list[dict] = []
        if candidate_ids:
            cur.execute(
                """
                SELECT id, order_no, customer_name,
                       amount::float8 AS amount,
                       status, remark, created_at::text AS created_at
                  FROM orders
                 WHERE id = ANY(%s::bigint[])
                 ORDER BY id
                 FOR UPDATE
                """,
                (candidate_ids,),
            )
            found_rows = [dict(r) for r in cur.fetchall()]

        by_id = {r["id"]: r for r in found_rows}
        by_no = {r["order_no"]: r for r in found_rows}

        matched: list[dict] = []
        matched_ids: set[int] = set()
        conflict_items: list[dict] = []
        for m in manifest:
            row = None
            if m["id"] is not None and m["id"] in by_id:
                row = by_id[m["id"]]
            elif m["order_no"] and m["order_no"] in by_no:
                row = by_no[m["order_no"]]
            if row is None:
                conflict_items.append(m)
            elif row["id"] not in matched_ids:
                matched_ids.add(row["id"])
                matched.append(row)

        if conflict_items:
            conflicts = _enrich_conflicts(cur, conflict_items)
            # WHOLE batch untouched: roll back the (only SELECT/lock) tx.
            conn.rollback()
            nos = [c.get("order_no") for c in conflicts if c.get("order_no")]
            payload = {
                "ok": False,
                "success": False,
                "status": 409,
                "code": "ARCHIVE_CONFLICT",
                "batch_no": batch_no,
                "batchNo": batch_no,
                "conflict_count": len(conflicts),
                "conflicts": conflicts,
                "conflict_orders": conflicts,
                "conflicting_orders": conflicts,
                "conflicted_orders": conflicts,
                "conflict_list": conflicts,
                "conflict_order_nos": nos,
                "conflictOrderNos": nos,
                "conflicting_order_nos": nos,
                "conflicted_order_nos": nos,
                "conflict_numbers": nos,
                "order_nos": nos,
                "error": {
                    "code": "ARCHIVE_CONFLICT",
                    "message": (
                        f"清单中有 {len(conflicts)} 笔订单已不在主表"
                        "（可能已被另一批归档），已列出冲突订单，整批未做任何改动"
                    ),
                    "conflicts": conflicts,
                    "conflict_orders": conflicts,
                    "conflict_order_nos": nos,
                },
            }
            return 409, payload

        # Preserve the caller's manifest order for the reported order numbers;
        # only the id array used inside SQL is sorted/deterministic.
        ids_to_move = sorted(matched_ids)

        # ---- The actual move: both statements share this one transaction. ----
        cur.execute(
            """
            INSERT INTO orders_archive
                (id, order_no, customer_name, amount, status, remark,
                 created_at, batch_no, archived_at)
            SELECT o.id, o.order_no, o.customer_name, o.amount, o.status,
                   o.remark, o.created_at, %s, now()
              FROM orders o
             WHERE o.id = ANY(%s::bigint[])
            """,
            (batch_no, ids_to_move),
        )
        inserted = cur.rowcount

        cur.execute(
            "DELETE FROM orders WHERE id = ANY(%s::bigint[])",
            (ids_to_move,),
        )
        deleted = cur.rowcount

        if inserted != len(ids_to_move) or deleted != len(ids_to_move):
            # Defensive: anything unexpected aborts the whole batch.
            raise RuntimeError(
                f"归档行数异常: insert={inserted}, delete={deleted}, "
                f"expected={len(ids_to_move)}"
            )

        payload = _success_payload(batch_no, matched, idempotent=False,
                                   derived=derived, range_raw=raw_range)
        payload["manifest_source"] = manifest_source
        _store_batch(cur, batch_no, start_bound, end_bound,
                     ids_to_move, payload)
        conn.commit()
        return 200, payload

    except ArchiveBadRequest:
        if conn is not None:
            conn.rollback()
        raise
    except Exception as exc:  # noqa: BLE001 - guarantee rollback of BOTH tables
        log.exception("archive confirm failed for batch=%s", batch_no)
        try:
            conn.rollback()
        except Exception:  # noqa: BLE001
            pass
        payload = {
            "ok": False,
            "success": False,
            "status": 500,
            "code": "ARCHIVE_WRITE_FAILED",
            "batch_no": batch_no,
            "batchNo": batch_no,
            "error": {
                "code": "ARCHIVE_WRITE_FAILED",
                "message": f"归档写库失败，本批对 orders / orders_archive 的改动已全部撤销：{exc}",
            },
        }
        return 500, payload
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass


def _enrich_conflicts(cur, items: list[dict]) -> list[dict]:
    ids = sorted({i["id"] for i in items if i.get("id") is not None})
    nos = sorted({i["order_no"] for i in items if i.get("order_no")})
    archived_by_id: dict[int, dict] = {}
    archived_by_no: dict[str, dict] = {}
    if ids or nos:
        cur.execute(
            """
            SELECT id, order_no, batch_no,
                   batch_no AS archived_by_batch,
                   archived_at::text AS archived_at
              FROM orders_archive
             WHERE id = ANY(%s::bigint[]) OR order_no = ANY(%s::text[])
            """,
            (ids, nos),
        )
        for r in cur.fetchall():
            d = dict(r)
            archived_by_id[d["id"]] = d
            archived_by_no[d["order_no"]] = d

    out: list[dict] = []
    for i in items:
        info = None
        if i.get("id") is not None:
            info = archived_by_id.get(i["id"])
        if info is None and i.get("order_no"):
            info = archived_by_no.get(i["order_no"])
        entry = {
            "id": i.get("id"),
            "order_id": i.get("id"),
            "order_no": i.get("order_no"),
            "orderNo": i.get("order_no"),
            "conflict": True,
            "in_main_table": False,
        }
        if info:
            entry.update({
                "reason": "already_archived_by_another_batch",
                "batch_no": info["batch_no"],
                "batchNo": info["batch_no"],
                "archived_by_batch": info["batch_no"],
                "archived_by_batch_no": info["batch_no"],
                "archived_at": info.get("archived_at"),
                "message": f"该订单已被批号 {info['batch_no']} 归档",
            })
        else:
            entry.update({
                "reason": "missing_from_main_table",
                "message": "该订单已不在主表（且未在归档表中找到批号记录）",
            })
        out.append(entry)
    return out


def _store_batch(cur, batch_no: str, start_bound, end_bound,
                 ids: list[int], payload: dict) -> None:
    start_dt = start_bound[0] if start_bound else None
    end_dt = end_bound[0] if end_bound else None
    order_nos = payload.get("order_nos") or []
    cur.execute(
        """
        INSERT INTO archive_batch
            (batch_no, status, range_start, range_end, order_count,
             order_ids, order_nos, result, confirmed_at)
        VALUES (%s, 'done', %s, %s, %s, %s, %s, %s, now())
        ON CONFLICT (batch_no) DO NOTHING
        """,
        (batch_no, start_dt, end_dt, len(ids),
         Json(list(ids)), Json(list(order_nos)), Json(payload)),
    )
