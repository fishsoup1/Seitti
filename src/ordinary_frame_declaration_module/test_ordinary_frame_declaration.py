"""Pure-memory tests for ordinary_frame_declaration."""

import copy
import hashlib
import json
import re
import unittest

from ordinary_frame_declaration import declared_frames, frame_receipt

PARENT = "/shell.html"
CHILD_DOCS = ("/child.html", "/child2.html", "/child3.html", "/child4.html")
GRANTED = "frame-not-granted"
STATIC = "frame-not-static"
GOOD_IFRAME = '<iframe class="panel" src="/child.html"></iframe>'


def make_frame(name, selector, target):
    return {"name": name, "selector": selector, "target": target}


def single_frames():
    return [make_frame("子文档", "iframe.panel", "/child.html")]


def make_grant(frames, paths=None, public_views=None, parent=PARENT, public_frames=None):
    if paths is None:
        paths = [parent, *CHILD_DOCS]
    if public_views is None:
        public_views = {
            path: {"title": "普通公开列表", "rows": []}
            for path in paths
            if isinstance(path, str) and path.startswith("/") and path != parent
        }
    if public_frames is None:
        public_frames = {parent: frames}
    return {
        "paths": paths,
        "publicFrames": public_frames,
        "publicViews": public_views,
    }


def make_doc(body, head="<title>普通父文档</title>"):
    return (
        '<!DOCTYPE html><html lang="zh-CN"><head>'
        + head
        + "</head><body>"
        + body
        + "</body></html>"
    ).encode("utf-8")


def canonical_revision(parent, frames):
    canonical = json.dumps(
        [parent, frames], ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


class OrdinaryFrameDeclarationTests(unittest.TestCase):
    def assert_error(self, message, func, *args):
        with self.assertRaises(ValueError) as ctx:
            func(*args)
        self.assertEqual(str(ctx.exception), message)
        self.assertEqual(ctx.exception.args, (message,))

    def test_valid_single_and_four_siblings(self):
        single = single_frames()
        grant = make_grant(single)
        snapshot = copy.deepcopy(grant)

        result = declared_frames(grant, PARENT)
        self.assertEqual(result, single)
        self.assertIsNot(result, single)
        self.assertEqual(set(result[0]), {"name", "selector", "target"})
        self.assertEqual(grant, snapshot)

        result[0]["name"] = "被调用方修改"
        result.append({"name": "额外", "selector": "iframe.x", "target": "/x.html"})
        self.assertEqual(grant, snapshot)

        four = [
            make_frame("子文档", "iframe.panel", "/child.html"),
            make_frame("Doc 2", "iframe#doc_2", "/child2.html"),
            make_frame("third_panel", "iframe._third-3", "/child3.html"),
            make_frame("四.号-4", "iframe.fourth", "/child4.html"),
        ]
        grant4 = make_grant(four)
        grant4_snapshot = copy.deepcopy(grant4)
        declared4 = declared_frames(grant4, PARENT)
        self.assertEqual(declared4, four)
        self.assertEqual(grant4, grant4_snapshot)

        body = (
            '<main>'
            '<iframe class="outer panel inner" src="/child.html" title="子文档"></iframe>'
            '<section><div><iframe id="doc_2" src="/child2.html" lang="zh-CN" dir="ltr"></iframe></div></section>'
            '<article><iframe class="_third-3 other" src="/child3.html"></iframe></article>'
            '<iframe class="fourth" src="/child4.html">\n\t </iframe>'
            '</main>'
        )
        receipt = frame_receipt(PARENT, declared4, make_doc(body))
        self.assertEqual(receipt["path"], PARENT)
        self.assertEqual(receipt["frames"], four)
        self.assertEqual(receipt["revision"], canonical_revision(PARENT, four))

    def test_class_token_and_id_matching_are_exact(self):
        frames = [
            make_frame("面板", "iframe.panel", "/child.html"),
            make_frame("侧栏", "iframe#side", "/child2.html"),
        ]
        valid_body = (
            '<div><iframe class="outer panel inner" src="/child.html"></iframe>'
            '<aside><iframe id="side" src="/child2.html"> \n\t </iframe></aside></div>'
        )
        receipt = frame_receipt(PARENT, frames, make_doc(valid_body))
        self.assertEqual(receipt["frames"], frames)

        bad_bodies = [
            '<iframe class="panel-extra" src="/child.html"></iframe>'
            '<iframe id="side" src="/child2.html"></iframe>',
            '<iframe class="Panel" src="/child.html"></iframe>'
            '<iframe id="side" src="/child2.html"></iframe>',
            '<iframe id="panel" src="/child.html"></iframe>'
            '<iframe id="side" src="/child2.html"></iframe>',
            '<iframe class="panel" src="/child.html"></iframe>'
            '<iframe class="side" src="/child2.html"></iframe>',
            '<iframe class="panel" src="/child.html"></iframe>'
            '<iframe id="side-extra" src="/child2.html"></iframe>',
            '<iframe class="panel" src="/child.html"></iframe>'
            '<iframe id="SIDE" src="/child2.html"></iframe>',
            '<iframe class="panel" src="/child.html"></iframe>'
            '<iframe id="side" class="panel" src="/child2.html"></iframe>',
            '<iframe class="panel" src="/child.html"></iframe>'
            '<iframe src="/child2.html"></iframe>',
        ]
        for index, body in enumerate(bad_bodies):
            with self.subTest(case=index):
                self.assert_error(STATIC, frame_receipt, PARENT, frames, make_doc(body))

        id_frames = [make_frame("面板", "iframe#panel", "/child.html")]
        self.assertEqual(
            frame_receipt(
                PARENT,
                id_frames,
                make_doc('<iframe id="panel" src="/child.html"></iframe>'),
            )["frames"],
            id_frames,
        )
        self.assert_error(
            STATIC,
            frame_receipt,
            PARENT,
            id_frames,
            make_doc('<iframe class="panel" src="/child.html"></iframe>'),
        )

    def test_declared_frames_rejects_duplicates_limits_and_bad_entries(self):
        valid = make_frame("子文档", "iframe.panel", "/child.html")

        duplicate_cases = {
            "duplicate-selector": [
                make_frame("甲", "iframe.panel", "/child.html"),
                make_frame("乙", "iframe.panel", "/child2.html"),
            ],
            "duplicate-target": [
                make_frame("甲", "iframe.panel", "/child.html"),
                make_frame("乙", "iframe.other", "/child.html"),
            ],
            "duplicate-name": [
                make_frame("同名", "iframe.panel", "/child.html"),
                make_frame("同名", "iframe.other", "/child2.html"),
            ],
            "empty-frames": [],
            "non-dict-item": ["not-a-dict"],
            "missing-key": [{"name": "子文档", "selector": "iframe.panel"}],
            "unknown-key": [
                {
                    "name": "子文档",
                    "selector": "iframe.panel",
                    "target": "/child.html",
                    "extra": "x",
                }
            ],
            "wrong-type-name": [make_frame(123, "iframe.panel", "/child.html")],
            "wrong-type-selector": [make_frame("子文档", None, "/child.html")],
            "wrong-type-target": [make_frame("子文档", "iframe.panel", b"/child.html")],
        }
        for label, frames in duplicate_cases.items():
            with self.subTest(case=label):
                self.assert_error(
                    GRANTED, declared_frames, make_grant(frames), PARENT
                )

        self.assert_error(GRANTED, declared_frames, make_grant(tuple([valid])), PARENT)
        self.assert_error(
            GRANTED,
            declared_frames,
            make_grant({"name": "not-a-list"}),
            PARENT,
        )

        five = [
            make_frame(f"面板{i}", f"iframe.p{i}", f"/child{i}.html")
            for i in range(1, 6)
        ]
        five_paths = [PARENT, *[f"/child{i}.html" for i in range(1, 6)]]
        five_views = {path: {} for path in five_paths[1:]}
        self.assert_error(
            GRANTED,
            declared_frames,
            make_grant(five, paths=five_paths, public_views=five_views),
            PARENT,
        )

        for good_name in ("a" * 40, "A_b-c.1 中文 2", "console", "COM10", "lpt0"):
            with self.subTest(good_name=good_name):
                grant = make_grant([make_frame(good_name, "iframe.panel", "/child.html")])
                self.assertEqual(declared_frames(grant, PARENT)[0]["name"], good_name)

        bad_names = [
            "a" * 41,
            " 子文档",
            "子文档 ",
            " ",
            "",
            "a/b",
            "a\nb",
            "😀",
            "password",
            "PassWord",
            "passwd",
            "username",
            "session",
            "token",
            "secret",
            "credential",
            "account",
            "cookie",
            "authorization",
            "authorisation",
            "API Key",
            "api-key",
            "api_key",
            "apikey",
            "private-key",
            "private key",
            "my.token",
            "用户密码",
            "会话",
            "数据凭据",
            "密钥",
            "令牌",
            "授权面板",
            "登录页",
            "CON",
            "con.txt",
            "NUL",
            "COM1",
            "lpt9.log",
            ".",
            "..",
            "__proto__",
            "Prototype",
            "constructor",
        ]
        for bad_name in bad_names:
            with self.subTest(bad_name=bad_name):
                grant = make_grant([make_frame(bad_name, "iframe.panel", "/child.html")])
                self.assert_error(GRANTED, declared_frames, grant, PARENT)

        for good_selector in (
            "iframe." + "a" * 33,
            "iframe._",
            "iframe#p-1_2",
            "iframe.Panel_2",
        ):
            with self.subTest(good_selector=good_selector):
                grant = make_grant(
                    [make_frame("子文档", good_selector, "/child.html")]
                )
                self.assertEqual(
                    declared_frames(grant, PARENT)[0]["selector"], good_selector
                )

        bad_selectors = [
            "iframe",
            "iframe.",
            "iframe#",
            "iframe.1bad",
            "iframe#-bad",
            "iframe.a.b",
            "iframe[a]",
            "iframe.a > b",
            "iframe.a b",
            "iframe.a:hover",
            "div.panel",
            "IFRAME.panel",
            "iframe .panel",
            "iframe." + "a" * 34,
            "iframe.token",
            "iframe#api_key",
            "iframe.Password",
            "iframe.panel!",
            "iframe.panel\n",
        ]
        for bad_selector in bad_selectors:
            with self.subTest(bad_selector=bad_selector):
                grant = make_grant(
                    [make_frame("子文档", bad_selector, "/child.html")]
                )
                self.assert_error(GRANTED, declared_frames, grant, PARENT)

        invalid_grants = [
            None,
            [],
            {"publicFrames": {PARENT: [valid]}, "publicViews": {"/child.html": {}}},
            {"paths": [PARENT, "/child.html"], "publicViews": {"/child.html": {}}},
            {"paths": [PARENT, "/child.html"], "publicFrames": {PARENT: [valid]}},
            {
                "paths": tuple([PARENT, "/child.html"]),
                "publicFrames": {PARENT: [valid]},
                "publicViews": {"/child.html": {}},
            },
            {
                "paths": PARENT,
                "publicFrames": {PARENT: [valid]},
                "publicViews": {"/child.html": {}},
            },
            {
                "paths": [PARENT, "/child.html", None],
                "publicFrames": {PARENT: [valid]},
                "publicViews": {"/child.html": {}},
            },
            {
                "paths": [PARENT, "/child.html"],
                "publicFrames": [],
                "publicViews": {"/child.html": {}},
            },
            {
                "paths": [PARENT, "/child.html"],
                "publicFrames": {PARENT: [valid]},
                "publicViews": [],
            },
            {
                "paths": [PARENT, "/child.html"],
                "publicFrames": {"/other.html": [valid]},
                "publicViews": {"/child.html": {}},
            },
            {
                "paths": [PARENT, "/child.html"],
                "publicFrames": {PARENT: {"name": "x"}},
                "publicViews": {"/child.html": {}},
            },
        ]
        for index, grant in enumerate(invalid_grants):
            with self.subTest(grant_case=index):
                self.assert_error(GRANTED, declared_frames, grant, PARENT)

        for bad_parent in (
            "/other.html",
            "shell.html",
            "https://example.com/shell.html",
            "/shell.HTML",
            "/token.html",
            123,
            None,
            b"/shell.html",
        ):
            with self.subTest(bad_parent=bad_parent):
                self.assert_error(
                    GRANTED, declared_frames, make_grant([valid]), bad_parent
                )

    def test_target_requires_granted_path_and_view_dict(self):
        valid = make_frame("子文档", "iframe.panel", "/child2.html")

        grant = make_grant(
            [valid],
            paths=[PARENT, "/child.html"],
            public_views={"/child.html": {}, "/child2.html": {}},
        )
        self.assert_error(GRANTED, declared_frames, grant, PARENT)

        for bad_view in (None, [], ["row"], "public", 7, True):
            with self.subTest(bad_view=bad_view):
                grant = make_grant(
                    [make_frame("子文档", "iframe.panel", "/child.html")],
                    paths=[PARENT, "/child.html"],
                    public_views={"/child.html": bad_view},
                )
                self.assert_error(GRANTED, declared_frames, grant, PARENT)

        grant = make_grant(
            [make_frame("自页", "iframe.panel", PARENT)],
            paths=[PARENT],
            public_views={PARENT: {}},
        )
        self.assert_error(GRANTED, declared_frames, grant, PARENT)

        grant = make_grant([single_frames()[0]], paths=[PARENT, "/child.html"], public_views={})
        self.assert_error(GRANTED, declared_frames, grant, PARENT)

        unrelated = make_grant(
            [single_frames()[0]],
            paths=[PARENT, "/child.html", "/other.html"],
            public_views={
                "/child.html": {"title": "公开列表", "rows": []},
                "/other.html": "ignored-unrelated-view",
            },
        )
        unrelated["publicFrames"]["/other.html"] = "ignored-unrelated-frames"
        self.assertEqual(declared_frames(unrelated, PARENT), single_frames())

        empty_view = make_grant([single_frames()[0]], public_views={"/child.html": {}})
        self.assertEqual(declared_frames(empty_view, PARENT), single_frames())

    def test_paths_reject_bad_forms_and_sensitive_words(self):
        valid = make_frame("子文档", "iframe.panel", "/child.html")
        bad_161 = "/" + "a" * 155 + ".html"
        bad_paths = [
            "shell.html",
            "./shell.html",
            "/",
            "/shell",
            "/shell.htm",
            "/shell.HTML",
            "/shell.html.",
            "https://example.com/shell.html",
            "//example.com/shell.html",
            "http:/shell.html",
            "C:/shell.html",
            "C:\\shell.html",
            "/a/../shell.html",
            "/a/./b.html",
            "/a//b.html",
            "/a.b/c.html",
            "/a.html/b.html",
            "/shell.html?x=1",
            "/shell.html#top",
            "/a\\b.html",
            "/a b.html",
            "/a%20b.html",
            "/shell.html/",
            "/.html",
            "/中文.html",
            "/café.html",
            "/token.html",
            "/my-Password.html",
            "/passwd.html",
            "/userName.html",
            "/session-1.html",
            "/api-key.html",
            "/apikey.html",
            "/api_key.html",
            "/api key.html",
            "/private-key.html",
            "/privatekey.html",
            "/private_key.html",
            "/credential.html",
            "/credentials.html",
            "/secret.html",
            "/account.html",
            "/cookie.html",
            "/authorization.html",
            "/authorisation.html",
            "/top-secret/page.html",
            bad_161,
        ]
        for index, bad_path in enumerate(bad_paths):
            with self.subTest(path=bad_path):
                self.assert_error(
                    GRANTED,
                    declared_frames,
                    make_grant([valid], paths=[bad_path], public_views={}),
                    bad_path,
                )

                grant = make_grant(
                    [make_frame("子文档", "iframe.panel", bad_path)],
                    paths=[PARENT, bad_path],
                    public_views={bad_path: {}},
                )
                self.assert_error(GRANTED, declared_frames, grant, PARENT)

        for bad_parent in (123, None, 4.5, b"/shell.html", ["/shell.html"]):
            with self.subTest(non_string_parent=bad_parent):
                self.assert_error(
                    GRANTED, declared_frames, make_grant([valid]), bad_parent
                )

        valid_160 = "/" + "a" * 154 + ".html"
        self.assertEqual(len(valid_160), 160)
        for good_target in ("/a.html", "/deep/A-b_1/c_D.html", valid_160):
            with self.subTest(good_target=good_target):
                grant = make_grant(
                    [make_frame("子文档", "iframe.panel", good_target)],
                    paths=[PARENT, good_target],
                    public_views={good_target: {}},
                )
                self.assertEqual(declared_frames(grant, PARENT)[0]["target"], good_target)

    def test_grant_paths_allows_unrelated_public_sources_but_rejects_non_strings(self):
        frames = single_frames()
        unrelated_paths = [
            "/public/tasks.json",
            "/public/exports/list.csv",
            "/public/archive/2026-12-24.json",
            "/public/feed.json?download=1",
            "/公开/普通任务.json",
        ]
        grant = make_grant(
            frames,
            paths=[PARENT, *unrelated_paths, "/child.html"],
            public_views={
                "/child.html": {"title": "普通公开列表", "rows": []},
                "/public/tasks.json": "ignored-unrelated-view",
            },
        )
        snapshot = copy.deepcopy(grant)
        result = declared_frames(grant, PARENT)
        self.assertEqual(result, frames)
        self.assertEqual(grant, snapshot)

        receipt = frame_receipt(PARENT, result, make_doc(GOOD_IFRAME))
        visible = json.dumps(
            {"frames": result, "receipt": receipt}, ensure_ascii=False, sort_keys=True
        )
        for path in unrelated_paths:
            self.assertNotIn(path, visible)

        json_target_grant = make_grant(
            [make_frame("数据", "iframe.panel", "/public/tasks.json")],
            paths=[PARENT, "/public/tasks.json"],
            public_views={"/public/tasks.json": {"rows": []}},
        )
        self.assert_error(GRANTED, declared_frames, json_target_grant, PARENT)

        json_parent_grant = make_grant(
            frames,
            paths=[PARENT, "/public/tasks.json", "/child.html"],
            public_views={"/child.html": {}},
        )
        self.assert_error(
            GRANTED, declared_frames, json_parent_grant, "/public/tasks.json"
        )

        for bad_entry in (
            None,
            123,
            4.5,
            True,
            b"/public/tasks.json",
            ["/public/tasks.json"],
            {"path": "/public/tasks.json"},
        ):
            with self.subTest(non_string_path=bad_entry):
                bad_grant = make_grant(frames)
                bad_grant["paths"].append(bad_entry)
                self.assert_error(GRANTED, declared_frames, bad_grant, PARENT)

    def test_frame_receipt_valid_revision_and_determinism(self):
        frames = declared_frames(make_grant(single_frames()), PARENT)
        frames_snapshot = copy.deepcopy(frames)
        raw = make_doc(
            '<div class="wrap"><p>父页面正文</p>'
            '<iframe class="panel" src="/child.html" title="子文档"></iframe></div>'
        )
        receipt = frame_receipt(PARENT, frames, raw)

        self.assertEqual(set(receipt), {"path", "frames", "revision"})
        self.assertEqual(receipt["path"], PARENT)
        self.assertEqual(receipt["frames"], frames)
        self.assertEqual(set(receipt["frames"][0]), {"name", "selector", "target"})
        self.assertEqual(receipt["revision"], canonical_revision(PARENT, frames))
        self.assertRegex(receipt["revision"], re.compile(r"\A[0-9a-f]{64}\Z"))
        self.assertEqual(frames, frames_snapshot)

        escaped_canonical = json.dumps(
            [PARENT, frames], ensure_ascii=True, sort_keys=True, separators=(",", ":")
        )
        self.assertNotEqual(
            receipt["revision"],
            hashlib.sha256(escaped_canonical.encode("utf-8")).hexdigest(),
        )

        receipt["frames"][0]["name"] = "改回执"
        self.assertEqual(frames, frames_snapshot)

        self.assertEqual(frame_receipt(PARENT, frames, raw), frame_receipt(PARENT, frames, raw))
        other_raw = make_doc(
            '<main><p>完全不同的父页面文字与结构</p>'
            '<section><iframe class=" panel " src="/child.html"> \n </iframe></section></main>'
        )
        self.assertEqual(frame_receipt(PARENT, frames, other_raw), frame_receipt(PARENT, frames, raw))

    def test_frame_receipt_never_returns_parent_text_or_attributes(self):
        frames = single_frames()
        markers = (
            "PARENT_HIDDEN_TEXT_9f3a",
            "PARENT_TITLE_MARKER_7c2d",
            "PARENT_ARIA_MARKER_4e8b",
            "IFRAME_TITLE_MARKER_1a2b",
            "COMMENT_HIDDEN_MARKER_6b7c",
        )
        raw = make_doc(
            f'<!-- {markers[4]} -->'
            f'<main><p>{markers[0]}</p><span aria-label="{markers[2]}">正文</span>'
            f'<iframe class="panel" src="/child.html" title="{markers[3]}" '
            f'lang="zh-CN" dir="ltr"></iframe></main>',
            head=f"<title>{markers[1]}</title>",
        )
        receipt = frame_receipt(PARENT, frames, raw)
        blob = json.dumps(receipt, ensure_ascii=False, sort_keys=True)
        for marker in markers:
            self.assertNotIn(marker, blob)
        self.assertNotIn("<", blob)
        self.assertNotIn(">", blob)
        self.assertEqual(set(receipt), {"path", "frames", "revision"})

        bad_raw = make_doc(f'<p>ERROR_LEAK_MARKER_5c6d</p><script>alert(1)</script>{GOOD_IFRAME}')
        with self.assertRaises(ValueError) as ctx:
            frame_receipt(PARENT, frames, bad_raw)
        self.assertEqual(ctx.exception.args, (STATIC,))
        self.assertEqual(str(ctx.exception), STATIC)
        self.assertNotIn("ERROR_LEAK_MARKER_5c6d", str(ctx.exception))

        bad_grant = make_grant([make_frame("密码_GRANT_MARKER_8e9f", "iframe.panel", "/child.html")])
        with self.assertRaises(ValueError) as ctx:
            declared_frames(bad_grant, PARENT)
        self.assertEqual(ctx.exception.args, (GRANTED,))
        self.assertEqual(str(ctx.exception), GRANTED)
        self.assertNotIn("GRANT_MARKER", str(ctx.exception))

    def test_frame_receipt_revalidates_frames_shape(self):
        raw = make_doc(GOOD_IFRAME)
        valid = single_frames()

        five = [
            make_frame(f"面板{i}", f"iframe.p{i}", f"/p{i}.html") for i in range(1, 6)
        ]
        bad_frame_lists = [
            [],
            five,
            [
                make_frame("甲", "iframe.panel", "/child.html"),
                make_frame("乙", "iframe.panel", "/child2.html"),
            ],
            [
                make_frame("甲", "iframe.panel", "/child.html"),
                make_frame("乙", "iframe.other", "/child.html"),
            ],
            [
                make_frame("同名", "iframe.panel", "/child.html"),
                make_frame("同名", "iframe.other", "/child2.html"),
            ],
            [
                {
                    "name": "子文档",
                    "selector": "iframe.panel",
                    "target": "/child.html",
                    "src": "/child.html",
                }
            ],
            [{"name": "子文档", "selector": "iframe.panel"}],
            ["not-a-dict"],
            tuple(valid),
            {"frame": valid[0]},
            None,
            [make_frame("CON", "iframe.panel", "/child.html")],
            [make_frame("用户密码", "iframe.panel", "/child.html")],
            [make_frame("子文档", "iframe.a.b", "/child.html")],
            [make_frame("子文档", "iframe.panel", "https://example.com/child.html")],
            [make_frame("子文档", "iframe.panel", "/token.html")],
            [make_frame("子文档", "iframe.panel", PARENT)],
            [make_frame("子文档", "iframe.panel", "/a/../child.html")],
        ]
        for index, frames in enumerate(bad_frame_lists):
            with self.subTest(frames_case=index):
                self.assert_error(STATIC, frame_receipt, PARENT, frames, raw)

        for bad_parent in (
            "shell.html",
            "/a/../shell.html",
            "/token.html",
            "/shell.HTML",
            "",
            None,
            123,
        ):
            with self.subTest(bad_parent=bad_parent):
                self.assert_error(STATIC, frame_receipt, bad_parent, valid, raw)

        bad_grant_frames = [make_frame("CON", "iframe.panel", "/child.html")]
        self.assert_error(
            GRANTED, declared_frames, make_grant(bad_grant_frames), PARENT
        )
        self.assert_error(
            STATIC, frame_receipt, PARENT, bad_grant_frames, make_doc(GOOD_IFRAME)
        )

    def test_frame_receipt_rejects_active_markup_and_unknown_attributes(self):
        frames = single_frames()

        def expect_doc(body, head="<title>父</title>"):
            self.assert_error(STATIC, frame_receipt, PARENT, frames, make_doc(body, head))

        expect_doc(GOOD_IFRAME + "<script>alert(1)</script>")
        expect_doc(GOOD_IFRAME, head="<title>父</title><script>alert(1)</script>")

        forbidden_snippets = [
            ("style", "<style>p{color:red}</style>"),
            ("base", '<base href="/">'),
            ("form", '<form action="/x"><input name="a"></form>'),
            ("input", '<input name="a">'),
            ("button", "<button>btn</button>"),
            ("select", "<select><option>a</option></select>"),
            ("textarea", "<textarea>x</textarea>"),
            ("object", '<object data="/x"></object>'),
            ("embed", '<embed src="/x">'),
            ("link", '<link rel="stylesheet" href="/x.css">'),
            ("meta", '<meta charset="utf-8">'),
            ("img", '<img src="/x.png" alt="x">'),
            ("picture", '<picture><source srcset="/x.png"></picture>'),
            ("video", '<video src="/x.mp4"></video>'),
            ("audio", '<audio src="/x.mp3"></audio>'),
            ("canvas", "<canvas>c</canvas>"),
            ("svg", "<svg><circle></circle></svg>"),
            ("math", "<math><mi>x</mi></math>"),
            ("template", "<template><p>t</p></template>"),
            ("noscript", "<noscript><p>n</p></noscript>"),
            ("frame", '<frame src="/x.html">'),
            ("frameset", "<frameset></frameset>"),
            ("details", "<details><summary>d</summary></details>"),
            ("foo", "<foo>bar</foo>"),
            ("custom", "<my-widget>x</my-widget>"),
        ]
        for label, snippet in forbidden_snippets:
            with self.subTest(tag=label):
                expect_doc(GOOD_IFRAME + snippet)

        bad_iframe_attrs = [
            'class="panel" srcdoc=\'<p>x</p>\'',
            'class="panel" onclick="x()"',
            'class="panel" onload="x()"',
            'class="panel" style="display:block"',
            'class="panel" name="panel"',
            'class="panel" sandbox=""',
            'class="panel" allow="fullscreen"',
            'class="panel" role="region"',
            'class="panel" aria-label="x"',
            'class="panel" hidden',
            'class="panel" data-x="1"',
            'class="panel" href="/x"',
        ]
        for attrs in bad_iframe_attrs:
            with self.subTest(iframe_attrs=attrs):
                expect_doc(f'<iframe {attrs} src="/child.html"></iframe>')

        bad_element_snippets = [
            '<div style="x"></div>',
            '<div onclick="x"></div>',
            '<div href="/x"></div>',
            '<div hidden></div>',
            '<div data-x="1"></div>',
            '<div aria-hidden="true"></div>',
            '<p srcdoc="x"></p>',
            '<div xmlns="x"></div>',
            '<span onmouseover="x()">t</span>',
        ]
        for snippet in bad_element_snippets:
            with self.subTest(element_snippet=snippet):
                expect_doc(GOOD_IFRAME + snippet)

        fallback_bodies = [
            '<iframe class="panel" src="/child.html"><p>fallback</p></iframe>',
            '<iframe class="panel" src="/child.html">fallback</iframe>',
            '<iframe class="panel" src="/child.html">&nbsp;</iframe>',
            '<iframe class="panel" src="/child.html">text<span>more</span></iframe>',
            '<iframe class="panel" src="/child.html">'
            '<iframe class="panel" src="/child.html"></iframe></iframe>',
        ]
        for body in fallback_bodies:
            with self.subTest(fallback=body):
                expect_doc(body)

        bad_src_bodies = [
            '<iframe class="panel"></iframe>',
            '<iframe class="panel" src=""></iframe>',
            '<iframe class="panel" src="https://example.com/child.html"></iframe>',
            '<iframe class="panel" src="//example.com/child.html"></iframe>',
            '<iframe class="panel" src="child.html"></iframe>',
            '<iframe class="panel" src="/child2.html"></iframe>',
            '<iframe class="panel" src="/child.html?x=1"></iframe>',
            '<iframe class="panel" src="/child.html#top"></iframe>',
            '<iframe class="panel" src="/child.html/"></iframe>',
            '<iframe class="panel" src=" /child.html"></iframe>',
            '<iframe class="panel" src="/child.html "></iframe>',
        ]
        for body in bad_src_bodies:
            with self.subTest(bad_src=body):
                expect_doc(body)

        expect_doc(GOOD_IFRAME + '<iframe src="/child.html"></iframe>')
        expect_doc(GOOD_IFRAME + '<iframe class="other" src="/child.html"></iframe>')

        expect_doc(GOOD_IFRAME + "</span>")
        expect_doc(GOOD_IFRAME + '<div class="a" class="b">x</div>')
        expect_doc(GOOD_IFRAME + "<p>a & b</p>")

        legacy_doctype = (
            '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN" '
            '"http://www.w3.org/TR/html4/strict.dtd"><html><body>'
            + GOOD_IFRAME
            + "</body></html>"
        ).encode("utf-8")
        self.assert_error(STATIC, frame_receipt, PARENT, frames, legacy_doctype)

    def test_frame_receipt_enforces_order_duplicates_and_missing_targets(self):
        frames = [
            make_frame("面板", "iframe.panel", "/child.html"),
            make_frame("侧栏", "iframe#side", "/child2.html"),
        ]
        good = (
            '<iframe class="panel" src="/child.html"></iframe>'
            '<iframe id="side" src="/child2.html"></iframe>'
        )
        self.assertEqual(frame_receipt(PARENT, frames, make_doc(good))["frames"], frames)

        bad_bodies = [
            '<iframe id="side" src="/child2.html"></iframe>'
            '<iframe class="panel" src="/child.html"></iframe>',
            '<iframe class="panel" src="/child.html"></iframe>'
            '<iframe class="panel" src="/child.html"></iframe>',
            '<iframe class="panel" src="/child.html"></iframe>',
            '<iframe class="panel" src="/child.html"></iframe>'
            '<iframe id="side" src="/child2.html"></iframe>'
            '<iframe class="extra" src="/child3.html"></iframe>',
            '<iframe class="panel" id="side" src="/child.html"></iframe>'
            '<iframe id="side" src="/child2.html"></iframe>',
            '<iframe class="panel" src="/child2.html"></iframe>'
            '<iframe id="side" src="/child2.html"></iframe>',
            '<iframe class="panel" src="/child2.html"></iframe>'
            '<iframe id="side" src="/child.html"></iframe>',
            "<p>没有 iframe</p>",
        ]
        for index, body in enumerate(bad_bodies):
            with self.subTest(order_case=index):
                self.assert_error(STATIC, frame_receipt, PARENT, frames, make_doc(body))

    def test_frame_receipt_rejects_ambiguous_iframe_dom_from_lxml_recovery(self):
        frames = single_frames()

        positive_docs = [
            '<IFRAME CLASS="panel" SRC="/child.html"></IFRAME>',
            '<iframe class="panel" src="/child.html"></iframe >',
            '<!-- <iframe class="panel" src="/evil.html"></iframe> -->' + GOOD_IFRAME,
            '<div aria-label=\'<iframe src="/evil.html"></iframe>\'>正文</div>'
            + GOOD_IFRAME,
            "<p>1 < 2</p>" + GOOD_IFRAME,
        ]
        for index, body in enumerate(positive_docs):
            with self.subTest(positive_case=index):
                receipt = frame_receipt(PARENT, frames, make_doc(body))
                self.assertEqual(receipt["frames"], frames)

        negative_raws = [
            make_doc(
                '<iframe class="panel" src="/child.html" src="/child2.html"></iframe>'
            ),
            make_doc(
                '<iframe class="panel" src="/child2.html" src="/child.html"></iframe>'
            ),
            make_doc(
                '<iframe class="panel" src="/child.html" src="/child.html"></iframe>'
            ),
            make_doc(
                '<iframe class="panel" SRC="/child2.html" src="/child.html"></iframe>'
            ),
            make_doc('<iframe class="panel" src="/child.html"/>'),
            make_doc('<iframe class="panel" src="/child.html"/><p>after</p>'),
            b'<!DOCTYPE html><html><body><iframe class="panel" src="/child.html">',
            b'<!DOCTYPE html><html><body><iframe class="panel" src="/child.html"></body></html>',
            make_doc('<iframe class="panel" src="/child.html"> \n\t '),
            make_doc('<iframe class="panel" src="/child.html"><p>after</p>'),
            make_doc(
                '<iframe class="panel" src="/child.html">'
                '<iframe class="panel" src="/child.html"></iframe>'
            ),
            make_doc(
                '<iframe class="panel" src="/child.html">'
                '<iframe class="panel" src="/child.html"></iframe></iframe>'
            ),
            make_doc("</iframe>" + GOOD_IFRAME),
        ]
        for index, raw in enumerate(negative_raws):
            with self.subTest(negative_case=index):
                self.assert_error(STATIC, frame_receipt, PARENT, frames, raw)

    def test_frame_receipt_enforces_raw_limits_encoding_and_element_limit(self):
        frames = single_frames()

        for bad_raw in (
            '<!DOCTYPE html><html><body></body></html>',
            bytearray(GOOD_IFRAME, "ascii"),
            memoryview(b""),
            None,
            123,
            b"",
            b"   \n\t ",
            b'<!DOCTYPE html><html><body><p>\xff</p></body></html>',
            b'<!DOCTYPE html><html><body><p>\xe4\xb8</p></body></html>',
        ):
            with self.subTest(bad_raw_type=type(bad_raw).__name__):
                self.assert_error(STATIC, frame_receipt, PARENT, frames, bad_raw)

        prefix = b'<!DOCTYPE html><html><body><p>'
        suffix = b"</p>" + GOOD_IFRAME.encode("ascii") + b"</body></html>"
        padding = 98_304 - len(prefix) - len(suffix)
        raw_max = prefix + b" " * padding + suffix
        raw_over = prefix + b" " * (padding + 1) + suffix
        self.assertEqual(len(raw_max), 98_304)
        self.assertEqual(len(raw_over), 98_305)
        self.assertEqual(frame_receipt(PARENT, frames, raw_max)["frames"], frames)
        self.assert_error(STATIC, frame_receipt, PARENT, frames, raw_over)

        head = b"<!DOCTYPE html><html><body>"
        tail = GOOD_IFRAME.encode("ascii") + b"</body></html>"
        raw_800 = head + b"<span></span>" * (800 - 3) + tail
        raw_801 = head + b"<span></span>" * (800 - 2) + tail
        self.assertEqual(frame_receipt(PARENT, frames, raw_800)["frames"], frames)
        self.assert_error(STATIC, frame_receipt, PARENT, frames, raw_801)

    def test_frame_receipt_allows_documented_static_html5_structure(self):
        frames = single_frames()
        body = (
            '<main id="main" class="layout" lang="zh-CN" dir="ltr" role="main" aria-label="主体">'
            "<article><header><h1>标题</h1></header>"
            "<section>"
            "<h2>二级</h2><h3>三级</h3><h4>四级</h4><h5>五级</h5><h6>六级</h6>"
            "<p>文字<strong>粗</strong><em>斜</em><b>粗体</b><i>斜体</i><span>行内</span>"
            "<code>code</code><kbd>k</kbd><samp>s</samp><var>v</var><cite>引</cite>"
            "<q>句</q><abbr>缩</abbr><dfn>定</dfn>"
            "<small>小</small><sub>下</sub><sup>上</sup><bdo dir=\"ltr\">双向</bdo>"
            "<del>删</del><ins>插</ins>"
            "<time>2026-12-24</time><br>换行</p>"
            "<ul><li>一</li></ul><ol><li>二</li></ol><dl><dt>题</dt><dd>释</dd></dl>"
            "<blockquote><p>引用</p></blockquote><pre><code>pre</code></pre><hr>"
            '<table><caption>表</caption><colgroup span="2"><col span="1"></colgroup>'
            '<thead><tr><th colspan="2">头</th></tr></thead>'
            '<tbody><tr><td rowspan="2">格</td><td>值</td></tr></tbody>'
            "<tfoot><tr><td>脚</td><td>注</td></tr></tfoot></table>"
            "<figure><figcaption>图注</figcaption></figure>"
            "<nav><p>导航</p></nav><aside><p>边注</p></aside>"
            "<address>地址</address>"
            "</section>"
            "<footer><p>页脚</p></footer>"
            "</article>"
            '<iframe class="panel" src="/child.html" title="子文档" lang="zh-CN" dir="ltr"></iframe>'
            "</main>"
        )
        receipt = frame_receipt(PARENT, frames, make_doc(body))
        self.assertEqual(receipt["frames"], frames)
        self.assertEqual(receipt["revision"], canonical_revision(PARENT, frames))


if __name__ == "__main__":
    unittest.main(verbosity=2)