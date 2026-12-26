"""Command-line entry points for the isolated Phase 1 module."""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any

from .errors import InvalidStateError, Phase1Error
from .ledger import Ledger
from .models import load_plan
from .policy import FileMemoryAdvisor
from .scrapy_worker import run_worker


def _print_json(prefix: str | None, value: Any) -> None:
    text = json.dumps(value, ensure_ascii=False, sort_keys=True)
    if prefix:
        sys.stdout.write(f"{prefix} {text}\n")
    else:
        sys.stdout.write(f"{text}\n")
    sys.stdout.flush()


def _cmd_worker(args: argparse.Namespace) -> int:
    advisor = FileMemoryAdvisor(args.memory_file) if args.memory_file else None
    result = run_worker(
        args.db,
        args.run_id,
        fault=args.fault,
        poll_interval_ms=args.poll_ms,
        memory_advisor=advisor,
    )
    _print_json("PHASE1_RESULT", result)
    return 2 if result.get("status") == "disk_error" or result.get("disk_error") else 0


def _cmd_create(args: argparse.Namespace) -> int:
    plan = load_plan(args.plan)
    with Ledger(args.db) as ledger:
        created = ledger.create_run(plan)
        _print_json(
            None,
            {
                "created": created,
                "run_id": plan.run_id,
                "plan_hash": plan.plan_hash,
                "flow_version": plan.flow_version,
                "input_count": len(plan.items),
            },
        )
    return 0


def _cmd_status(args: argparse.Namespace) -> int:
    with Ledger(args.db) as ledger:
        _print_json(None, ledger.get_run(args.run_id))
    return 0


def _cmd_control(args: argparse.Namespace) -> int:
    with Ledger(args.db) as ledger:
        action = args.action
        if action == "pause":
            changed = ledger.pause_run(args.run_id)
        elif action == "resume":
            changed = ledger.resume_run(args.run_id)
        elif action in ("stop_task", "cancel"):
            changed = ledger.cancel_run(args.run_id)
        elif action == "stop_acceleration":
            changed = ledger.stop_acceleration(args.run_id)
        elif action == "reopen":
            changed = ledger.reopen_blocked_run(args.run_id)
        else:  # pragma: no cover - argparse choices constrain this
            raise InvalidStateError(f"unknown action: {action}")
        _print_json(
            None,
            {"run_id": args.run_id, "action": action, "changed": changed},
        )
    return 0


def _cmd_resolve_block(args: argparse.Namespace) -> int:
    with Ledger(args.db) as ledger:
        changed = ledger.resolve_site_block(args.site_key, note=args.note)
        _print_json(
            None,
            {"site_key": args.site_key, "resolved": changed, "note": args.note},
        )
    return 0


def _cmd_quota(args: argparse.Namespace) -> int:
    with Ledger(args.db) as ledger:
        if args.clear:
            ledger.clear_cross_task_quota(args.site_key)
            _print_json(None, {"site_key": args.site_key, "cleared": True})
        else:
            ledger.set_cross_task_quota(
                args.site_key,
                max_in_flight=args.max_in_flight,
                min_interval_ms=args.min_interval_ms,
            )
            _print_json(
                None,
                {
                    "site_key": args.site_key,
                    "max_in_flight": args.max_in_flight,
                    "min_interval_ms": args.min_interval_ms,
                },
            )
    return 0


def _cmd_output(args: argparse.Namespace) -> int:
    with Ledger(args.db) as ledger:
        rows = ledger.fetch_output(args.run_id, dedupe=not args.raw)
        _print_json(None, rows)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="opensilk_phase1")
    sub = parser.add_subparsers(dest="command", required=True)

    worker = sub.add_parser("worker", help="run one single-crawler worker segment")
    worker.add_argument("--db", required=True)
    worker.add_argument("--run-id", required=True)
    worker.add_argument(
        "--fault",
        choices=["before_commit", "after_commit_before_ack"],
        default=None,
    )
    worker.add_argument("--poll-ms", type=int, default=10)
    worker.add_argument("--memory-file", default=None)
    worker.set_defaults(func=_cmd_worker)

    create = sub.add_parser("create", help="validate and freeze a plan")
    create.add_argument("--db", required=True)
    create.add_argument("--plan", required=True)
    create.set_defaults(func=_cmd_create)

    status = sub.add_parser("status", help="show a run summary")
    status.add_argument("--db", required=True)
    status.add_argument("--run-id", required=True)
    status.set_defaults(func=_cmd_status)

    control = sub.add_parser("control", help="pause/resume/stop/stop acceleration")
    control.add_argument("--db", required=True)
    control.add_argument("--run-id", required=True)
    control.add_argument(
        "--action",
        required=True,
        choices=[
            "pause",
            "resume",
            "stop_task",
            "cancel",
            "stop_acceleration",
            "reopen",
        ],
    )
    control.set_defaults(func=_cmd_control)

    resolve = sub.add_parser("resolve-block", help="manually resolve a site block")
    resolve.add_argument("--db", required=True)
    resolve.add_argument("--site-key", required=True)
    resolve.add_argument("--note", default="manual")
    resolve.set_defaults(func=_cmd_resolve_block)

    quota = sub.add_parser("quota", help="set/clear cross-task site quota")
    quota.add_argument("--db", required=True)
    quota.add_argument("--site-key", required=True)
    quota.add_argument("--max-in-flight", type=int, default=1)
    quota.add_argument("--min-interval-ms", type=int, default=0)
    quota.add_argument("--clear", action="store_true")
    quota.set_defaults(func=_cmd_quota)

    output = sub.add_parser("output", help="print deterministic output rows")
    output.add_argument("--db", required=True)
    output.add_argument("--run-id", required=True)
    output.add_argument("--raw", action="store_true")
    output.set_defaults(func=_cmd_output)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except Phase1Error as exc:
        _print_json(
            "PHASE1_ERROR",
            {"error_type": type(exc).__name__, "message": str(exc)},
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())