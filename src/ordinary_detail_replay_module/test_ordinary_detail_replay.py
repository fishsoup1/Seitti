"""Pure unit tests for R100 ordinary detail replay review contracts."""

from __future__ import annotations

import copy
import hashlib
import json
import os
import sys
import unittest

_SRC_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), os.pardir))
sys.path.insert(0, _SRC_DIR)

from ordinary_detail_job_shape import validate_detail_job
from ordinary_detail_replay import new_detail_replay_spec, review_detail_replay

ERROR = "detail-replay-not-available"
PREVIOUS_ID = "0123456789abcdef0123456789abcdef"
PREVIOUS_STATE = "completed"
OWNER = "source-task_01"
SOURCE_REVISION = "a" * 64

EXPECTED_REVIEW_KEYS = [
    "previousRunId",
    "previousState",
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
]


def make_job() -> dict:
    return {
        "name": "合成详情计划",
        "origin": "http://127.0.0.1:51234",
        "siteId": "site_alpha",
        "paths": ["/detail/one.html", "/detail/two.html"],
        "engine": "static-detail",
        "list": "article.entry",
        "fields": [
            {"name": "标题"},
            {"name": "作者"},
            {"name": "详情·正文"},
            {"name": "详情·日期"},
            {"name": "详情来源行号"},
            {"name": "详情路径"},
            {"name": "详情状态"},
            {"name": "详情说明"},
        ],
        "timeoutMs": 3000,
        "authorized": True,
        "sourceTaskId": OWNER,
        "format": "declared-detail",
        "detailBatch": {
            "sourcePath": "/list/index.html",
            "revision": SOURCE_REVISION,
            "parentFields": [
                {"name": "标题", "selector": "h2.title"},
                {"name": "作者", "selector": "span.author"},
            ],
            "items": [
                {"rowIndex": 0, "target": "/detail/one.html"},
                {"rowIndex": 3, "target": "/detail/two.html"},
            ],
            "detailFields": [
                {"name": "正文", "selector": "p.content"},
                {"name": "日期", "selector": "time.published"},
            ],
        },
    }


def expected_revision(
    job: dict,
    previous_id: str = PREVIOUS_ID,
    previous_state: str = PREVIOUS_STATE,
    owner: str = OWNER,
) -> str:
    canonical = json.dumps(
        [previous_id, previous_state, owner, job],
        sort_keys=True,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


class OrdinaryDetailReplayTests(unittest.TestCase):
    def assert_unavailable(self, func, *args, **kwargs) -> None:
        with self.assertRaises(ValueError) as caught:
            func(*args, **kwargs)
        self.assertEqual(caught.exception.args, (ERROR,))

    def test_review_returns_only_plan_metadata_and_deep_copies(self) -> None:
        job = make_job()
        original = copy.deepcopy(job)
        self.assertEqual(validate_detail_job(job), original)

        review = review_detail_replay(job, PREVIOUS_ID, PREVIOUS_STATE, OWNER)

        self.assertEqual(list(review), EXPECTED_REVIEW_KEYS)
        self.assertEqual(
            review,
            {
                "previousRunId": PREVIOUS_ID,
                "previousState": PREVIOUS_STATE,
                "owner": OWNER,
                "reviewRevision": expected_revision(job),
                "name": "合成详情计划",
                "origin": "http://127.0.0.1:51234",
                "siteId": "site_alpha",
                "engine": "static-detail",
                "sourcePath": "/list/index.html",
                "sourceRevision": SOURCE_REVISION,
                "parentFields": [
                    {"name": "标题", "selector": "h2.title"},
                    {"name": "作者", "selector": "span.author"},
                ],
                "detailFields": [
                    {"name": "正文", "selector": "p.content"},
                    {"name": "日期", "selector": "time.published"},
                ],
                "items": [
                    {"rowIndex": 0, "target": "/detail/one.html"},
                    {"rowIndex": 3, "target": "/detail/two.html"},
                ],
            },
        )
        self.assertEqual(job, original)

        for excluded in (
            "paths",
            "list",
            "fields",
            "timeoutMs",
            "authorized",
            "format",
            "sourceTaskId",
            "detailBatch",
        ):
            self.assertNotIn(excluded, review)

        self.assertIsNot(review["parentFields"], job["detailBatch"]["parentFields"])
        self.assertIsNot(review["detailFields"], job["detailBatch"]["detailFields"])
        self.assertIsNot(review["items"], job["detailBatch"]["items"])
        self.assertIsNot(review["items"][0], job["detailBatch"]["items"][0])

        review["parentFields"][0]["name"] = "篡改"
        review["detailFields"].append({"name": "注入", "selector": "p.injected"})
        review["items"][0]["target"] = "/detail/changed.html"
        self.assertEqual(job, original)

        other = make_job()
        frozen = review_detail_replay(other, PREVIOUS_ID, "stopped", OWNER)
        other["detailBatch"]["parentFields"][0]["selector"] = "p.changed"
        other["detailBatch"]["detailFields"][0]["name"] = "changed"
        other["detailBatch"]["items"][1]["target"] = "/detail/changed.html"
        other["paths"][0] = "/detail/changed.html"
        self.assertEqual(frozen["parentFields"][0]["selector"], "h2.title")
        self.assertEqual(frozen["detailFields"][0]["name"], "正文")
        self.assertEqual(frozen["items"][1]["target"], "/detail/two.html")

    def test_new_spec_returns_independent_copy_and_preserves_every_field(self) -> None:
        job = make_job()
        expected = copy.deepcopy(job)
        review = review_detail_replay(job, PREVIOUS_ID, PREVIOUS_STATE, OWNER)

        rebuilt = new_detail_replay_spec(
            job,
            PREVIOUS_ID,
            PREVIOUS_STATE,
            OWNER,
            review["reviewRevision"],
            True,
        )

        self.assertEqual(rebuilt, expected)
        self.assertEqual(list(rebuilt), list(job))
        self.assertEqual(list(rebuilt["detailBatch"]), list(job["detailBatch"]))
        self.assertNotIn("runId", rebuilt)

        self.assertIsNot(rebuilt, job)
        self.assertIsNot(rebuilt["paths"], job["paths"])
        self.assertIsNot(rebuilt["fields"], job["fields"])
        self.assertIsNot(rebuilt["fields"][0], job["fields"][0])
        self.assertIsNot(rebuilt["detailBatch"], job["detailBatch"])
        self.assertIsNot(
            rebuilt["detailBatch"]["parentFields"],
            job["detailBatch"]["parentFields"],
        )
        self.assertIsNot(
            rebuilt["detailBatch"]["detailFields"],
            job["detailBatch"]["detailFields"],
        )
        self.assertIsNot(rebuilt["detailBatch"]["items"], job["detailBatch"]["items"])
        self.assertIsNot(
            rebuilt["detailBatch"]["items"][0],
            job["detailBatch"]["items"][0],
        )

        rebuilt["name"] = "已改动"
        rebuilt["paths"].append("/detail/three.html")
        rebuilt["fields"][0]["name"] = "已改动"
        rebuilt["detailBatch"]["sourcePath"] = "/list/changed.html"
        rebuilt["detailBatch"]["items"][0]["rowIndex"] = 99
        self.assertEqual(job, expected)
        self.assertEqual(review["name"], "合成详情计划")
        self.assertEqual(review["items"][0]["rowIndex"], 0)

        source = make_job()
        source_review = review_detail_replay(
            source,
            PREVIOUS_ID,
            PREVIOUS_STATE,
            OWNER,
        )
        frozen = new_detail_replay_spec(
            source,
            PREVIOUS_ID,
            PREVIOUS_STATE,
            OWNER,
            source_review["reviewRevision"],
            True,
        )
        source["name"] = "已改动"
        source["paths"].clear()
        source["detailBatch"]["detailFields"][0]["selector"] = "p.changed"
        source["detailBatch"]["items"][1]["target"] = "/detail/changed.html"
        self.assertEqual(frozen, expected)

    def test_unconfirmed_new_spec_is_rejected(self) -> None:
        job = make_job()
        original = copy.deepcopy(job)
        review = review_detail_replay(job, PREVIOUS_ID, PREVIOUS_STATE, OWNER)

        for confirmed in (
            False,
            0,
            1,
            "true",
            "True",
            None,
            [True],
            {"confirmed": True},
        ):
            with self.subTest(confirmed=confirmed):
                self.assert_unavailable(
                    new_detail_replay_spec,
                    job,
                    PREVIOUS_ID,
                    PREVIOUS_STATE,
                    OWNER,
                    review["reviewRevision"],
                    confirmed,
                )

        self.assertEqual(job, original)

    def test_run_scope_and_order_changes_invalidate_old_revision(self) -> None:
        job = make_job()
        base_review = review_detail_replay(job, PREVIOUS_ID, PREVIOUS_STATE, OWNER)
        base_revision = base_review["reviewRevision"]

        other_run_id = "fedcba9876543210fedcba9876543210"
        other_run_review = review_detail_replay(
            job,
            other_run_id,
            PREVIOUS_STATE,
            OWNER,
        )
        self.assertNotEqual(other_run_review["reviewRevision"], base_revision)
        self.assert_unavailable(
            new_detail_replay_spec,
            job,
            other_run_id,
            PREVIOUS_STATE,
            OWNER,
            base_revision,
            True,
        )
        self.assertEqual(
            new_detail_replay_spec(
                job,
                other_run_id,
                PREVIOUS_STATE,
                OWNER,
                other_run_review["reviewRevision"],
                True,
            ),
            job,
        )

        stopped_review = review_detail_replay(job, PREVIOUS_ID, "stopped", OWNER)
        self.assertNotEqual(stopped_review["reviewRevision"], base_revision)
        self.assert_unavailable(
            new_detail_replay_spec,
            job,
            PREVIOUS_ID,
            "stopped",
            OWNER,
            base_revision,
            True,
        )

        cases: list[tuple[str, dict]] = []

        def add_case(label: str, mutate) -> None:
            candidate = make_job()
            mutate(candidate)
            cases.append((label, candidate))

        add_case("name", lambda c: c.update(name="合成详情计划二"))
        add_case("origin", lambda c: c.update(origin="http://127.0.0.1:52000"))
        add_case("site", lambda c: c.update(siteId="site_beta"))
        add_case("list", lambda c: c.update(list="section.entry"))
        add_case(
            "source-path",
            lambda c: c["detailBatch"].update(sourcePath="/list/alternate.html"),
        )

        def swap_scope_order(candidate: dict) -> None:
            candidate["paths"] = ["/detail/two.html", "/detail/one.html"]
            candidate["detailBatch"]["items"] = [
                {"rowIndex": 0, "target": "/detail/two.html"},
                {"rowIndex": 3, "target": "/detail/one.html"},
            ]

        add_case("scope-order", swap_scope_order)

        def add_scope_item(candidate: dict) -> None:
            candidate["paths"].append("/detail/three.html")
            candidate["detailBatch"]["items"].append(
                {"rowIndex": 9, "target": "/detail/three.html"}
            )

        add_case("scope-item", add_scope_item)
        add_case(
            "item-row-index",
            lambda c: c["detailBatch"]["items"][1].update(rowIndex=7),
        )
        add_case(
            "parent-selector",
            lambda c: c["detailBatch"]["parentFields"][0].update(
                selector="h3.headline"
            ),
        )

        def rename_detail_field(candidate: dict) -> None:
            candidate["detailBatch"]["detailFields"][0]["name"] = "内容"
            candidate["fields"][2]["name"] = "详情·内容"

        add_case("detail-field-name", rename_detail_field)

        for label, changed in cases:
            with self.subTest(case=label):
                self.assertEqual(validate_detail_job(changed), changed)
                changed_review = review_detail_replay(
                    changed,
                    PREVIOUS_ID,
                    PREVIOUS_STATE,
                    OWNER,
                )
                self.assertNotEqual(
                    changed_review["reviewRevision"],
                    base_revision,
                )
                self.assert_unavailable(
                    new_detail_replay_spec,
                    changed,
                    PREVIOUS_ID,
                    PREVIOUS_STATE,
                    OWNER,
                    base_revision,
                    True,
                )
                self.assertEqual(
                    new_detail_replay_spec(
                        changed,
                        PREVIOUS_ID,
                        PREVIOUS_STATE,
                        OWNER,
                        changed_review["reviewRevision"],
                        True,
                    ),
                    changed,
                )

    def test_only_completed_and_stopped_histories_are_accepted(self) -> None:
        job = make_job()
        original = copy.deepcopy(job)

        for state in ("completed", "stopped"):
            with self.subTest(accepted=state):
                review = review_detail_replay(job, PREVIOUS_ID, state, OWNER)
                self.assertEqual(review["previousState"], state)
                self.assertEqual(
                    review["reviewRevision"],
                    expected_revision(job, previous_state=state),
                )

        for state in (
            "blocked",
            "failed",
            "running",
            "paused",
            "draft",
            "Completed",
            "STOPPED",
            "",
            None,
            0,
            False,
        ):
            with self.subTest(rejected=state):
                self.assert_unavailable(
                    review_detail_replay,
                    job,
                    PREVIOUS_ID,
                    state,
                    OWNER,
                )
                correctly_hashed_for_state = expected_revision(
                    job,
                    previous_state=state,
                )
                self.assert_unavailable(
                    new_detail_replay_spec,
                    job,
                    PREVIOUS_ID,
                    state,
                    OWNER,
                    correctly_hashed_for_state,
                    True,
                )

        self.assertEqual(job, original)

    def test_forged_or_non_strict_owner_is_rejected(self) -> None:
        job = make_job()
        original = copy.deepcopy(job)
        other_owner = "other-task_02"

        other_owner_digest = expected_revision(job, owner=other_owner)
        self.assert_unavailable(
            review_detail_replay,
            job,
            PREVIOUS_ID,
            PREVIOUS_STATE,
            other_owner,
        )
        self.assert_unavailable(
            new_detail_replay_spec,
            job,
            PREVIOUS_ID,
            PREVIOUS_STATE,
            other_owner,
            other_owner_digest,
            True,
        )

        other_job = make_job()
        other_job["sourceTaskId"] = other_owner
        self.assert_unavailable(
            review_detail_replay,
            other_job,
            PREVIOUS_ID,
            PREVIOUS_STATE,
            OWNER,
        )
        self.assertEqual(
            review_detail_replay(
                other_job,
                PREVIOUS_ID,
                PREVIOUS_STATE,
                other_owner,
            )["owner"],
            other_owner,
        )

        class OwnerSubclass(str):
            pass

        invalid_owners = (
            "",
            " owner",
            "owner ",
            "owner\n",
            "-owner",
            "owner name",
            "任务",
            "a" * 97,
            None,
            123,
            True,
            OwnerSubclass(OWNER),
        )
        for owner in invalid_owners:
            with self.subTest(owner=owner):
                self.assert_unavailable(
                    review_detail_replay,
                    job,
                    PREVIOUS_ID,
                    PREVIOUS_STATE,
                    owner,
                )
                self.assert_unavailable(
                    new_detail_replay_spec,
                    job,
                    PREVIOUS_ID,
                    PREVIOUS_STATE,
                    owner,
                    "0" * 64,
                    True,
                )

        self.assertEqual(job, original)

    def test_invalid_path_engine_and_extra_fields_are_rejected(self) -> None:
        base_revision = review_detail_replay(
            make_job(),
            PREVIOUS_ID,
            PREVIOUS_STATE,
            OWNER,
        )["reviewRevision"]
        cases: list[tuple[str, dict]] = []

        def add_case(label: str, mutate) -> None:
            candidate = make_job()
            mutate(candidate)
            cases.append((label, candidate))

        add_case("engine", lambda c: c.update(engine="browser-detail"))
        add_case("format", lambda c: c.update(format="declared-detail-v2"))
        add_case("timeout", lambda c: c.update(timeoutMs=3001))
        add_case("authorized", lambda c: c.update(authorized=False))
        add_case(
            "source-url",
            lambda c: c["detailBatch"].update(
                sourcePath="https://example.test/list.html"
            ),
        )
        add_case(
            "source-traversal",
            lambda c: c["detailBatch"].update(sourcePath="/list/../index.html"),
        )

        def target_traversal(candidate: dict) -> None:
            candidate["detailBatch"]["items"][0]["target"] = "/detail/../one.html"
            candidate["paths"][0] = "/detail/../one.html"

        add_case("target-traversal", target_traversal)

        def target_is_source(candidate: dict) -> None:
            candidate["detailBatch"]["items"][0]["target"] = "/list/index.html"
            candidate["paths"][0] = "/list/index.html"

        add_case("target-is-source", target_is_source)

        def mismatched_paths(candidate: dict) -> None:
            candidate["paths"] = ["/detail/two.html", "/detail/one.html"]

        add_case("paths-mismatch", mismatched_paths)

        def derived_columns(candidate: dict) -> None:
            candidate["fields"][0]["name"] = "标题2"

        add_case("derived-columns", derived_columns)
        add_case(
            "extra-top-level",
            lambda c: c.update(actualRows=[["secret"]]),
        )
        add_case(
            "extra-batch",
            lambda c: c["detailBatch"].update(outputPath="/tmp/out.json"),
        )
        add_case(
            "extra-item",
            lambda c: c["detailBatch"]["items"][0].update(actualValue="secret"),
        )
        add_case(
            "extra-field",
            lambda c: c["detailBatch"]["detailFields"][0].update(value="secret"),
        )

        for label, changed in cases:
            with self.subTest(case=label):
                original = copy.deepcopy(changed)
                self.assert_unavailable(
                    review_detail_replay,
                    changed,
                    PREVIOUS_ID,
                    PREVIOUS_STATE,
                    OWNER,
                )
                self.assert_unavailable(
                    new_detail_replay_spec,
                    changed,
                    PREVIOUS_ID,
                    PREVIOUS_STATE,
                    OWNER,
                    base_revision,
                    True,
                )
                self.assertEqual(changed, original)

    def test_source_revision_changes_review_revision_and_canonical_binding(self) -> None:
        job_a = make_job()
        job_b = make_job()
        job_b["detailBatch"]["revision"] = "b" * 64

        review_a = review_detail_replay(job_a, PREVIOUS_ID, PREVIOUS_STATE, OWNER)
        review_b = review_detail_replay(job_b, PREVIOUS_ID, PREVIOUS_STATE, OWNER)

        self.assertEqual(review_a["sourceRevision"], SOURCE_REVISION)
        self.assertEqual(review_b["sourceRevision"], "b" * 64)
        self.assertNotEqual(
            review_a["reviewRevision"],
            review_b["reviewRevision"],
        )
        self.assertEqual(review_a["reviewRevision"], expected_revision(job_a))
        self.assertEqual(review_b["reviewRevision"], expected_revision(job_b))

        canonical = json.dumps(
            [PREVIOUS_ID, PREVIOUS_STATE, OWNER, job_a],
            sort_keys=True,
            ensure_ascii=False,
            allow_nan=False,
            separators=(",", ":"),
        )
        self.assertIn("合成详情计划", canonical)
        self.assertNotIn("\\u5408", canonical)
        self.assertNotIn(": ", canonical)
        self.assertNotIn(", ", canonical)
        self.assertEqual(
            review_a["reviewRevision"],
            hashlib.sha256(canonical.encode("utf-8")).hexdigest(),
        )

        self.assert_unavailable(
            new_detail_replay_spec,
            job_b,
            PREVIOUS_ID,
            PREVIOUS_STATE,
            OWNER,
            review_a["reviewRevision"],
            True,
        )
        self.assertEqual(
            new_detail_replay_spec(
                job_b,
                PREVIOUS_ID,
                PREVIOUS_STATE,
                OWNER,
                review_b["reviewRevision"],
                True,
            ),
            job_b,
        )

        reordered = {
            key: job_b[key] for key in reversed(list(job_b))
        }
        reordered["detailBatch"] = {
            key: job_b["detailBatch"][key]
            for key in reversed(list(job_b["detailBatch"]))
        }
        reordered_review = review_detail_replay(
            reordered,
            PREVIOUS_ID,
            PREVIOUS_STATE,
            OWNER,
        )
        self.assertEqual(
            reordered_review["reviewRevision"],
            review_b["reviewRevision"],
        )

    def test_review_revision_must_be_exact_and_match_recomputed_value(self) -> None:
        job = make_job()
        original = copy.deepcopy(job)
        review_revision = review_detail_replay(
            job,
            PREVIOUS_ID,
            PREVIOUS_STATE,
            OWNER,
        )["reviewRevision"]

        self.assertRegex(review_revision, r"\A[0-9a-f]{64}\Z")
        wrong_lowercase = "0" * 64
        self.assertNotEqual(wrong_lowercase, review_revision)

        invalid_revisions = (
            review_revision.upper(),
            "A" * 64,
            review_revision[:-1],
            review_revision + "0",
            "g" * 64,
            review_revision + "\n",
            " " + review_revision,
            "f" * 63,
            wrong_lowercase,
            None,
            123,
            review_revision.encode("ascii"),
        )
        for candidate in invalid_revisions:
            with self.subTest(revision=candidate):
                self.assert_unavailable(
                    new_detail_replay_spec,
                    job,
                    PREVIOUS_ID,
                    PREVIOUS_STATE,
                    OWNER,
                    candidate,
                    True,
                )

        self.assertEqual(job, original)

    def test_invalid_spec_shape_maps_to_replay_error_without_mutation(self) -> None:
        bad_specs = (
            None,
            [],
            {},
            "spec",
            {"name": "合成详情计划"},
        )
        for bad in bad_specs:
            with self.subTest(spec=bad):
                self.assert_unavailable(
                    review_detail_replay,
                    bad,
                    PREVIOUS_ID,
                    PREVIOUS_STATE,
                    OWNER,
                )
                self.assert_unavailable(
                    new_detail_replay_spec,
                    bad,
                    PREVIOUS_ID,
                    PREVIOUS_STATE,
                    OWNER,
                    "0" * 64,
                    True,
                )

        missing_batch = make_job()
        missing_batch.pop("detailBatch")
        original = copy.deepcopy(missing_batch)
        self.assert_unavailable(
            review_detail_replay,
            missing_batch,
            PREVIOUS_ID,
            PREVIOUS_STATE,
            OWNER,
        )
        self.assertEqual(missing_batch, original)


if __name__ == "__main__":
    unittest.main()