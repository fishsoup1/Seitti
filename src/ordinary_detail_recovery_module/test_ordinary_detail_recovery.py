"""Dedicated contract/ledger tests for independent detail recovery (pure local SQLite)."""
from __future__ import annotations

import contextlib
import copy
import json
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

MODULE_DIR = Path(__file__).resolve().parent
SRC = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MODULE_DIR))
sys.path.insert(0, str(SRC))

from ordinary_detail_job_shape import columns, compose_detail_record  # noqa: E402
from ordinary_detail_recovery import (  # noqa: E402
    RECOVERY_NOT_AVAILABLE,
    create_detail_recovery,
    review_detail_recovery,
    with_recovery_lineage,
)
from ordinary_task_core import commit_page, create, db, dumps, finish, status  # noqa: E402

OWNER = "saved-detail-owner_1"
ROW_INDICES = (1, 3, 5)
EXPECTED_REVIEW_KEYS = [
    "previousRunId",
    "previousState",
    "reason",
    "owner",
    "reviewRevision",
    "name",
    "origin",
    "siteId",
    "engine",
    "sourcePath",
    "sourceRevision",
    "parentFields",
    "detailFields",
    "items",
    "committedCount",
    "totalItems",
]


def make_spec(row_indices=ROW_INDICES) -> dict:
    items = [{"rowIndex": r, "target": f"/detail/item-{r}.html"} for r in row_indices]
    parent_fields = [{"name": "标题", "selector": "h2.title"}]
    detail_fields = [{"name": "正文", "selector": "p.body"}]
    return {
        "name": "补采单元计划",
        "origin": "http://127.0.0.1:54321",
        "siteId": "site_alpha",
        "paths": [it["target"] for it in items],
        "engine": "static-detail",
        "list": "article.entry",
        "fields": [{"name": n} for n in columns(parent_fields, detail_fields)],
        "timeoutMs": 3000,
        "authorized": True,
        "sourceTaskId": OWNER,
        "format": "declared-detail",
        "detailBatch": {
            "sourcePath": "/list/index.html",
            "revision": "b" * 64,
            "parentFields": parent_fields,
            "items": items,
            "detailFields": detail_fields,
        },
    }


class DetailRecoveryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="os-r01b-unit-")
        self.path = Path(self.tmp.name) / "local.sqlite"
        db(self.path).close()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def open(self):
        return db(self.path)

    def review(self, parent, owner=OWNER):
        with contextlib.closing(self.open()) as con:
            return review_detail_recovery(con, parent, owner)

    def seed(self, committed=1, reason="requested-stop", spec=None) -> str:
        s = copy.deepcopy(spec if spec is not None else make_spec())
        con = self.open()
        try:
            j = create(con, s)
            with con:
                con.execute("UPDATE os_ordinary_job SET state='running' WHERE id=?", (j,))
            for i, item in enumerate(s["detailBatch"]["items"][:committed]):
                row = compose_detail_record(
                    s, i, [f"父标题{item['rowIndex']}"], {"正文": f"正文{item['rowIndex']}"}
                )
                commit_page(con, j, i, engine="static-detail", data=[row])
            finish(con, j, reason)
            return j
        finally:
            con.close()

    def snapshot(self) -> dict[str, list[tuple]]:
        con = self.open()
        try:
            return {
                "job": [tuple(r) for r in con.execute("SELECT * FROM os_ordinary_job ORDER BY id")],
                "page": [tuple(r) for r in con.execute("SELECT * FROM os_ordinary_page ORDER BY job,idx")],
                "row": [tuple(r) for r in con.execute("SELECT * FROM os_ordinary_row ORDER BY job,idx,seq")],
                "key": [tuple(r) for r in con.execute("SELECT * FROM os_ordinary_key ORDER BY job,key_json,row_json")],
            }
        finally:
            con.close()

    def assert_rejected_no_write(self, fn, *args) -> None:
        before = self.snapshot()
        with contextlib.closing(self.open()) as con:
            with self.assertRaises(ValueError) as caught:
                fn(con, *args)
        self.assertEqual(caught.exception.args, (RECOVERY_NOT_AVAILABLE,))
        self.assertEqual(self.snapshot(), before)

    def test_review_contract_exact_prefix_and_tail_only(self) -> None:
        parent = self.seed(1, "requested-stop")
        before = self.snapshot()
        review = self.review(parent)
        self.assertEqual(list(review), EXPECTED_REVIEW_KEYS)
        self.assertEqual(review["previousRunId"], parent)
        self.assertEqual(review["previousState"], "stopped")
        self.assertEqual(review["reason"], "requested-stop")
        self.assertEqual(review["owner"], OWNER)
        self.assertEqual(review["committedCount"], 1)
        self.assertEqual(review["totalItems"], 3)
        self.assertEqual(
            review["items"],
            [
                {"rowIndex": 3, "target": "/detail/item-3.html"},
                {"rowIndex": 5, "target": "/detail/item-5.html"},
            ],
        )
        self.assertEqual(review["sourceRevision"], "b" * 64)
        self.assertRegex(review["reviewRevision"], r"\A[0-9a-f]{64}\Z")
        self.assertNotIn("paths", review)
        self.assertNotIn("fields", review)
        self.assertEqual(self.snapshot(), before)

        # Uncommitted items do not assert whether the item was requested or failed.
        self.assertEqual(set(review["items"][0]), {"rowIndex", "target"})

    def test_allowed_exact_terminal_pairs_and_other_rejected(self) -> None:
        allowed = [
            (1, "requested-stop", "stopped"),
            (0, "request-timeout", "failed"),
            (2, "ordinary-transport-failed", "failed"),
        ]
        for committed, reason, expected_state in allowed:
            with self.subTest(reason=reason, committed=committed):
                parent = self.seed(committed, reason)
                r = self.review(parent)
                self.assertEqual(r["previousState"], expected_state)
                self.assertEqual(r["committedCount"], committed)

        invalid_pairs = [
            ("stopped", "done"),
            ("stopped", "user-stop"),
            ("failed", "failed"),
            ("failed", "request-timeout-after-retry"),  # substring lookalike
            ("failed", "ordinary-transport-failed-v2"),
            ("failed", "connection-timeout"),
            ("blocked", "authentication"),
            ("blocked", "permission"),
            ("blocked", "rate-limit"),
            ("blocked", "captcha"),
            ("blocked", "detail-source-changed"),
            ("blocked", "disallowed-by-publisher"),
            ("paused", "requested-pause"),
            ("running", ""),
            ("draft", ""),
            ("completed", "done"),
        ]
        for state, reason in invalid_pairs:
            with self.subTest(state=state, reason=reason):
                parent = self.seed(1, "requested-stop")
                with contextlib.closing(self.open()) as con:
                    with con:
                        con.execute("UPDATE os_ordinary_job SET state=?,reason=? WHERE id=?", (state, reason, parent))
                self.assert_rejected_no_write(review_detail_recovery, parent, OWNER)
                self.assert_rejected_no_write(create_detail_recovery, parent, OWNER, "0" * 64, [3], True)

    def test_terminal_all_committed_or_nonterminal_request_rejected(self) -> None:
        parent = self.seed(3, "requested-stop")
        self.assert_rejected_no_write(review_detail_recovery, parent, OWNER)
        for req in ("stop", "pause"):
            p = self.seed(1, "request-timeout")
            with contextlib.closing(self.open()) as con:
                with con:
                    con.execute("UPDATE os_ordinary_job SET request=? WHERE id=?", (req, p))
            self.assert_rejected_no_write(review_detail_recovery, p, OWNER)

    def test_create_preserves_original_rowindex_subset_and_immutable_parent(self) -> None:
        parent = self.seed(1, "requested-stop")
        review = self.review(parent)
        before_parent = self.parent_snapshot(parent)

        with contextlib.closing(self.open()) as con:
            child = create_detail_recovery(con, parent, OWNER, review["reviewRevision"], [5], True)
            self.assertNotEqual(child, parent)
            st = with_recovery_lineage(con, child, status(con, child))
            self.assertEqual((st["state"], st["next"], st["rows"]), ("draft", 0, 0))
            self.assertEqual((st["replayedFrom"], st["operation"], st["detailRecoveryFrom"]), (parent, "detail-recovery", parent))
            child_spec = json.loads(con.execute("SELECT spec FROM os_ordinary_job WHERE id=?", (child,)).fetchone()[0])
            self.assertEqual(child_spec["detailBatch"]["items"], [{"rowIndex": 5, "target": "/detail/item-5.html"}])
            self.assertEqual(child_spec["paths"], ["/detail/item-5.html"])
            self.assertEqual(child_spec["fields"], make_spec()["fields"])
            self.assertEqual(child_spec["detailBatch"]["revision"], "b" * 64)
            for private_key in ("_grant", "_detail", "actualRows", "results"):
                self.assertNotIn(private_key, child_spec)

        self.assertEqual(self.parent_snapshot(parent), before_parent)
        with contextlib.closing(self.open()) as con:
            reopened = with_recovery_lineage(con, child, status(con, child))
            self.assertEqual((reopened["operation"], reopened["detailRecoveryFrom"], reopened["replayedFrom"]), ("detail-recovery", parent, parent))
            self.assertEqual(reopened["rows"], 0)

    def parent_snapshot(self, parent: str):
        with contextlib.closing(self.open()) as con:
            job_row = con.execute("SELECT * FROM os_ordinary_job WHERE id=?", (parent,)).fetchone()
            pages = [tuple(r) for r in con.execute("SELECT * FROM os_ordinary_page WHERE job=? ORDER BY idx", (parent,))]
            rows = [tuple(r) for r in con.execute("SELECT * FROM os_ordinary_row WHERE job=? ORDER BY idx,seq", (parent,))]
            return (tuple(job_row), pages, rows)

    def test_selection_and_confirmation_validation(self) -> None:
        parent = self.seed(1, "requested-stop")
        rev = self.review(parent)["reviewRevision"]
        bad_rows = ([], [1], [99], [0], [3, 3], [5, 3], [True], ["3"], [3.0], [5] * 9, "3", None)
        for rows in bad_rows:
            with self.subTest(rows=rows):
                self.assert_rejected_no_write(create_detail_recovery, parent, OWNER, rev, rows, True)
        for confirmed in (False, 0, 1, "true", None):
            self.assert_rejected_no_write(create_detail_recovery, parent, OWNER, rev, [3], confirmed)
        for bad_owner in ("other-owner", OWNER + " ", "", None):
            self.assert_rejected_no_write(create_detail_recovery, parent, bad_owner, rev, [3], True)
        self.assert_rejected_no_write(create_detail_recovery, "0" * 32, OWNER, rev, [3], True)
        self.assert_rejected_no_write(review_detail_recovery, parent, "other-owner")

    def test_stale_revision_and_ledger_corruption_rejected(self) -> None:
        parent = self.seed(1, "requested-stop")
        rev = self.review(parent)["reviewRevision"]
        with contextlib.closing(self.open()) as con:
            with con:
                con.execute("UPDATE os_ordinary_row SET data='{}' WHERE job=? AND idx=0", (parent,))
        self.assert_rejected_no_write(create_detail_recovery, parent, OWNER, rev, [3], True)

        mutations = [
            "UPDATE os_ordinary_page SET idx=2 WHERE job=?",
            "DELETE FROM os_ordinary_page WHERE job=?",
            "UPDATE os_ordinary_page SET engine='playwright' WHERE job=?",
            "UPDATE os_ordinary_page SET row_count=2 WHERE job=?",
            "UPDATE os_ordinary_job SET next=2 WHERE id=?",
            "UPDATE os_ordinary_job SET actual='playwright' WHERE id=?",
            "UPDATE os_ordinary_job SET next=-1 WHERE id=?",
            "UPDATE os_ordinary_job SET source_task_id='other-owner' WHERE id=?",
            "UPDATE os_ordinary_job SET page_plan='{broken' WHERE id=?",
            "UPDATE os_ordinary_job SET page_plan=json_object('paths',json_array('/other.html'),'end','','issue','') WHERE id=?",
            "UPDATE os_ordinary_job SET source_task_id='other-owner' WHERE id=?",
        ]
        for sql in mutations:
            with self.subTest(sql=sql):
                p = self.seed(1, "requested-stop")
                with contextlib.closing(self.open()) as con:
                    con.execute("PRAGMA foreign_keys=OFF")
                    with con:
                        con.execute(sql, (p,))
                self.assert_rejected_no_write(review_detail_recovery, p, OWNER)

        for case in ("extra-seq", "orphan-page", "dedup-key", "bad-revision-format"):
            with self.subTest(case=case):
                p = self.seed(1, "requested-stop")
                with contextlib.closing(self.open()) as con:
                    con.execute("PRAGMA foreign_keys=OFF")
                    with con:
                        if case == "extra-seq":
                            con.execute("INSERT INTO os_ordinary_row VALUES (?,?,?,?)", (p, 0, 1, "{}"))
                        elif case == "orphan-page":
                            con.execute("INSERT INTO os_ordinary_page VALUES (?,?,?,?)", (p, 1, "static-detail", 1))
                        elif case == "dedup-key":
                            con.execute("INSERT INTO os_ordinary_key VALUES (?,?,?)", (p, "k", "r"))
                        else:
                            con.execute("UPDATE os_ordinary_job SET spec=json_set(spec,'$.detailBatch.revision',?) WHERE id=?", ("B" * 64, p))
                self.assert_rejected_no_write(review_detail_recovery, p, OWNER)

        p = self.seed(1, "requested-stop")
        with contextlib.closing(self.open()) as con:
            row_obj = json.loads(con.execute("SELECT data FROM os_ordinary_row WHERE job=? AND idx=0", (p,)).fetchone()[0])
            path_key = [k for k in row_obj if k.startswith("详情路径")][0]
            row_obj[path_key] = "/detail/item-5.html"
            with con:
                con.execute("UPDATE os_ordinary_row SET data=? WHERE job=? AND idx=0", (dumps(row_obj), p))
        self.assert_rejected_no_write(review_detail_recovery, p, OWNER)

    def test_revision_binds_owner_parent_state_reason_spec_and_items(self) -> None:
        p1 = self.seed(1, "request-timeout")
        p2 = self.seed(1, "request-timeout")
        r1 = self.review(p1)
        r2 = self.review(p2)
        self.assertNotEqual(r1["reviewRevision"], r2["reviewRevision"])
        self.assert_rejected_no_write(create_detail_recovery, p2, OWNER, r1["reviewRevision"], [3], True)
        with contextlib.closing(self.open()) as con:
            with con:
                con.execute("UPDATE os_ordinary_job SET updated=updated+1 WHERE id=?", (p1,))
        self.assert_rejected_no_write(create_detail_recovery, p1, OWNER, r1["reviewRevision"], [3], True)

    def test_concurrent_duplicate_create_is_atomic_and_idempotent(self) -> None:
        parent = self.seed(1, "request-timeout")
        rev = self.review(parent)["reviewRevision"]
        before_jobs = len(self.snapshot()["job"])

        def worker(_):
            with contextlib.closing(self.open()) as c:
                return create_detail_recovery(c, parent, OWNER, rev, [5], True)

        with ThreadPoolExecutor(max_workers=4) as pool:
            ids = list(pool.map(worker, range(4)))
        self.assertEqual(len(set(ids)), 1)
        snap = self.snapshot()
        self.assertEqual(len(snap["job"]), before_jobs + 1)
        self.assertEqual([r for r in snap["row"] if r[0] == ids[0]], [])
        self.assertEqual([r for r in snap["page"] if r[0] == ids[0]], [])


    def set_page_plan(self, parent: str, plan: dict | str) -> None:
        raw = plan if type(plan) is str else dumps(plan)
        with contextlib.closing(self.open()) as con:
            with con:
                con.execute("UPDATE os_ordinary_job SET page_plan=? WHERE id=?", (raw, parent))

    def base_plan(self) -> dict:
        return {"paths": [it["target"] for it in make_spec()["detailBatch"]["items"]], "end": "", "issue": ""}

    def test_lineage_normal_three_shapes_review_and_create(self) -> None:
        ancestor = "a" * 32
        shapes = [
            ("ordinary-empty-plan", ""),
            ("ordinary-base-plan", self.base_plan()),
            ("full-replay-lineage", {**self.base_plan(), "replayedFrom": ancestor}),
            (
                "recovery-lineage",
                {
                    **self.base_plan(),
                    "replayedFrom": ancestor,
                    "detailRecoveryFrom": ancestor,
                    "operation": "detail-recovery",
                },
            ),
        ]
        for label, plan in shapes:
            with self.subTest(shape=label):
                parent = self.seed(1, "request-timeout")
                self.set_page_plan(parent, plan)
                before = self.parent_snapshot(parent)
                review = self.review(parent)
                self.assertEqual(review["committedCount"], 1)
                self.assertEqual(len(review["items"]), 2)
                with contextlib.closing(self.open()) as con:
                    child = create_detail_recovery(con, parent, OWNER, review["reviewRevision"], [5], True)
                    child_plan = json.loads(con.execute("SELECT page_plan FROM os_ordinary_job WHERE id=?", (child,)).fetchone()[0])
                    self.assertEqual(
                        (child_plan["replayedFrom"], child_plan["detailRecoveryFrom"], child_plan["operation"]),
                        (parent, parent, "detail-recovery"),
                    )
                    st = with_recovery_lineage(con, child, status(con, child))
                    self.assertEqual((st["rows"], st["state"], st["operation"]), (0, "draft", "detail-recovery"))
                self.assertEqual(self.parent_snapshot(parent), before)

    def test_lineage_corruption_rejected_in_review_and_create_zero_write(self) -> None:
        other = "c" * 32
        base = self.base_plan()
        recovery_base = {**base, "replayedFrom": "b" * 32, "detailRecoveryFrom": "b" * 32, "operation": "detail-recovery"}
        bad_cases: list[tuple[str, dict]] = [
            (
                "architect-repro-invalid-operation-bad-recovery-id",
                {**base, "operation": "invalid", "detailRecoveryFrom": "not-a-valid-id"},
            ),
            ("unknown-operation-replay-word", {**base, "replayedFrom": "b" * 32, "operation": "replay"}),
            ("unknown-operation-detail-replay", {**base, "replayedFrom": "b" * 32, "operation": "detail-replay"}),
            ("operation-empty-string", {**base, "operation": ""}),
            ("operation-wrong-type-int", {**base, "operation": 1}),
            ("operation-wrong-type-bool", {**base, "operation": True}),
            ("operation-wrong-type-list", {**base, "operation": ["detail-recovery"]}),
            ("operation-null", {**base, "replayedFrom": "b" * 32, "operation": None}),
            ("recovery-op-missing-both-sources", {**base, "operation": "detail-recovery"}),
            ("recovery-op-missing-replayed-from", {**base, "operation": "detail-recovery", "detailRecoveryFrom": "b" * 32}),
            ("recovery-op-missing-detail-recovery-from", {**base, "operation": "detail-recovery", "replayedFrom": "b" * 32}),
            ("two-sources-without-operation", {**base, "replayedFrom": "b" * 32, "detailRecoveryFrom": "b" * 32}),
            ("recovery-from-without-any-companion", {**base, "detailRecoveryFrom": "b" * 32}),
            ("replayed-from-null-looks-ordinary", {**base, "replayedFrom": None}),
            ("recovery-from-null", {**recovery_base, "detailRecoveryFrom": None}),
            ("replayed-from-int", {**base, "replayedFrom": 123}),
            ("replayed-from-bool", {**base, "replayedFrom": True}),
            ("replayed-from-list", {**base, "replayedFrom": []}),
            ("replayed-from-dict", {**base, "replayedFrom": {}}),
            ("recovery-from-wrong-type-int", {**recovery_base, "detailRecoveryFrom": 7}),
            ("replayed-from-empty", {**base, "replayedFrom": ""}),
            ("recovery-from-empty", {**recovery_base, "detailRecoveryFrom": ""}),
            ("replayed-from-invalid-text", {**base, "replayedFrom": "not-a-valid-id"}),
            ("replayed-from-uppercase-hex", {**base, "replayedFrom": "B" * 32}),
            ("replayed-from-too-short", {**base, "replayedFrom": "b" * 31}),
            ("replayed-from-too-long", {**base, "replayedFrom": "b" * 33}),
            ("recovery-from-bad-hex", {**recovery_base, "detailRecoveryFrom": "z" * 32}),
            ("plain-replay-self-reference", {**base, "replayedFrom": "SELF"}),
            ("recovery-self-reference-both", {**base, "replayedFrom": "SELF", "detailRecoveryFrom": "SELF", "operation": "detail-recovery"}),
            ("recovery-sources-mismatch", {**base, "replayedFrom": "b" * 32, "detailRecoveryFrom": other, "operation": "detail-recovery"}),
            ("recovery-detail-from-is-parent-only", {**base, "replayedFrom": "b" * 32, "detailRecoveryFrom": "SELF", "operation": "detail-recovery"}),
            ("unknown-extra-marker-key", {**base, "sourceRunId": "b" * 32}),
            ("plan-json-null", None),  # raw JSON literal 'null'
        ]
        for label, template in bad_cases:
            with self.subTest(case=label):
                parent = self.seed(1, "requested-stop")
                clean_rev = self.review(parent)["reviewRevision"]
                if label == "plan-json-null":
                    self.set_page_plan(parent, "null")
                else:
                    plan = copy.deepcopy(template)
                    if plan.get("replayedFrom") == "SELF":
                        plan["replayedFrom"] = parent
                    if plan.get("detailRecoveryFrom") == "SELF":
                        plan["detailRecoveryFrom"] = parent
                    self.set_page_plan(parent, plan)
                self.assert_rejected_no_write(review_detail_recovery, parent, OWNER)
                self.assert_rejected_no_write(create_detail_recovery, parent, OWNER, clean_rev, [3], True)

    def test_second_confirm_rejects_nonpristine_existing_draft_zero_write(self) -> None:
        # Baseline idempotent confirmation on an untouched draft succeeds and changes nothing.
        parent = self.seed(1, "request-timeout")
        rev = self.review(parent)["reviewRevision"]
        with contextlib.closing(self.open()) as con:
            child = create_detail_recovery(con, parent, OWNER, rev, [5], True)
            self.assertEqual(create_detail_recovery(con, parent, OWNER, rev, [5], True), child)

        cases = [
            ("proof-nonempty", "UPDATE os_ordinary_job SET proof='{\"kind\":\"forged\"}' WHERE id=?"),
            ("actual-static-detail", "UPDATE os_ordinary_job SET actual='static-detail' WHERE id=?"),
            ("actual-other-engine", "UPDATE os_ordinary_job SET actual='playwright' WHERE id=?"),
            ("dedup-key-on-draft", "INSERT INTO os_ordinary_key VALUES (?,?,?)"),
            ("orphan-page-on-draft", "INSERT INTO os_ordinary_page VALUES (?,?,?,?)"),
            ("page-and-row-on-draft", "PAGE_AND_ROW"),
        ]
        for label, sql in cases:
            with self.subTest(pseudoDraft=label):
                p = self.seed(1, "request-timeout")
                r = self.review(p)["reviewRevision"]
                with contextlib.closing(self.open()) as con:
                    cid = create_detail_recovery(con, p, OWNER, r, [5], True)
                    with con:
                        if sql == "PAGE_AND_ROW":
                            sub_spec = json.loads(con.execute("SELECT spec FROM os_ordinary_job WHERE id=?", (cid,)).fetchone()[0])
                            rec = compose_detail_record(sub_spec, 0, ["父标题5"], {"正文": "正文5"})
                            con.execute("INSERT INTO os_ordinary_page VALUES (?,?,?,?)", (cid, 0, "static-detail", 1))
                            con.execute("INSERT INTO os_ordinary_row VALUES (?,?,?,?)", (cid, 0, 0, dumps(rec)))
                        elif sql == "INSERT INTO os_ordinary_key VALUES (?,?,?)":
                            con.execute(sql, (cid, "k", "r"))
                        elif sql == "INSERT INTO os_ordinary_page VALUES (?,?,?,?)":
                            con.execute(sql, (cid, 0, "static-detail", 0))
                        else:
                            con.execute(sql, (cid,))
                self.assert_rejected_no_write(create_detail_recovery, p, OWNER, r, [5], True)

    def test_second_confirm_rejects_after_parent_ledger_change_zero_write(self) -> None:
        for mode in ("committed-row-value-changed", "extra-committed-prefix-added"):
            with self.subTest(parentLedgerChange=mode):
                p = self.seed(1, "request-timeout")
                r = self.review(p)["reviewRevision"]
                with contextlib.closing(self.open()) as con:
                    first_child = create_detail_recovery(con, p, OWNER, r, [5], True)
                    with con:
                        if mode == "committed-row-value-changed":
                            raw = con.execute("SELECT data FROM os_ordinary_row WHERE job=? AND idx=0", (p,)).fetchone()[0]
                            obj = json.loads(raw)
                            key = [k for k in obj if not k.startswith("详情")][0]
                            obj[key] = "已被改动的父值"
                            con.execute("UPDATE os_ordinary_row SET data=? WHERE job=? AND idx=0", (dumps(obj), p))
                        else:
                            item = make_spec()["detailBatch"]["items"][1]
                            rec = compose_detail_record(make_spec(), 1, [f"父标题{item['rowIndex']}"], {"正文": "新补提交"})
                            con.execute("INSERT INTO os_ordinary_page VALUES (?,?,?,?)", (p, 1, "static-detail", 1))
                            con.execute("INSERT INTO os_ordinary_row VALUES (?,?,?,?)", (p, 1, 0, dumps(rec)))
                            con.execute("UPDATE os_ordinary_job SET next=2 WHERE id=?", (p,))
                before = self.snapshot()
                with contextlib.closing(self.open()) as con:
                    with self.assertRaises(ValueError) as caught:
                        create_detail_recovery(con, p, OWNER, r, [5], True)
                    self.assertEqual(caught.exception.args, (RECOVERY_NOT_AVAILABLE,))
                self.assertEqual(self.snapshot(), before)
                self.assertTrue(any(row[0] == first_child for row in before["job"]))


if __name__ == "__main__":
    unittest.main()
