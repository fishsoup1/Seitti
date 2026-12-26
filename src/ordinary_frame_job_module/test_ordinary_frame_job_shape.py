import copy
import unittest

from ordinary_frame_job_shape import compose_frame_records, validate_frame_job


JOB_ERROR = "invalid-declared-frame-job"
RESULT_ERROR = "frame-result-unconfirmed"


def make_spec():
    return {
        "name": "商品列表 页面",
        "origin": "http://127.0.0.1:51234",
        "siteId": "site_01-A",
        "paths": ["/frames/list.html"],
        "engine": "static-frame",
        "list": "article.item-card",
        "fields": [
            {"name": "标题", "selector": "h2.title"},
            {"name": "发布时间", "selector": "time.published-at"},
        ],
        "timeoutMs": 2500,
        "authorized": True,
        "sourceTaskId": "Task_01-a",
        "format": "declared-frame",
        "framePlan": {
            "parentPath": "/pages/parent.html",
            "revision": "0123456789abcdef" * 4,
            "frame": {
                "name": "内容框架",
                "selector": "iframe#content",
                "target": "/frames/list.html",
            },
            "list": "article.item-card",
            "availableFields": [
                {"name": "标题", "selector": "h2.title"},
                {"name": "价格", "selector": "span.price"},
                {"name": "发布时间", "selector": "time.published-at"},
            ],
        },
    }


def make_tr_spec():
    spec = make_spec()
    spec["list"] = "tr.row-item"
    spec["framePlan"]["list"] = "tr.row-item"
    spec["framePlan"]["availableFields"] = [
        {"name": "名称", "selector": "td.cell-name"},
        {"name": "数量", "selector": "td.cell-count"},
        {"name": "备注", "selector": "td.cell-note"},
    ]
    spec["fields"] = [
        {"name": "名称", "selector": "td.cell-name"},
        {"name": "备注", "selector": "td.cell-note"},
    ]
    return spec


def make_observed(spec, rows=None):
    plan = spec["framePlan"]
    frame = plan["frame"]
    fields = [
        {"name": field["name"], "selector": field["selector"]}
        for field in plan["availableFields"]
    ]
    if rows is None:
        rows = [
            [f"值{row}-{column}" for column in range(len(fields))]
            for row in range(2)
        ]
    return {
        "parentPath": plan["parentPath"],
        "revision": plan["revision"],
        "frame": {
            "name": frame["name"],
            "selector": frame["selector"],
            "target": frame["target"],
        },
        "view": {
            "path": frame["target"],
            "list": plan["list"],
            "fields": fields,
            "rows": rows,
        },
    }


class ShapeTestCase(unittest.TestCase):
    def assertInvalidJob(self, spec):
        with self.assertRaises(ValueError) as context:
            validate_frame_job(spec)
        self.assertEqual(context.exception.args, (JOB_ERROR,))
        self.assertEqual(str(context.exception), JOB_ERROR)

    def assertUnconfirmed(self, spec, observed):
        with self.assertRaises(ValueError) as context:
            compose_frame_records(spec, observed)
        self.assertEqual(context.exception.args, (RESULT_ERROR,))
        self.assertEqual(str(context.exception), RESULT_ERROR)


class ValidateSuccessTests(ShapeTestCase):
    def test_valid_spec_returns_exact_shape_and_values(self):
        spec = make_spec()
        result = validate_frame_job(spec)

        self.assertEqual(result, spec)
        self.assertEqual(
            list(result.keys()),
            [
                "name",
                "origin",
                "siteId",
                "paths",
                "engine",
                "list",
                "fields",
                "timeoutMs",
                "authorized",
                "sourceTaskId",
                "format",
                "framePlan",
            ],
        )
        self.assertEqual(
            list(result["framePlan"].keys()),
            ["parentPath", "revision", "frame", "list", "availableFields"],
        )
        self.assertEqual(
            list(result["framePlan"]["frame"].keys()),
            ["name", "selector", "target"],
        )
        for entry in result["fields"]:
            self.assertEqual(list(entry.keys()), ["name", "selector"])
        for entry in result["framePlan"]["availableFields"]:
            self.assertEqual(list(entry.keys()), ["name", "selector"])
        self.assertEqual(result["paths"], ["/frames/list.html"])
        self.assertEqual(result["list"], result["framePlan"]["list"])
        self.assertEqual(result["framePlan"]["frame"]["target"], result["paths"][0])
        self.assertEqual(
            [field["name"] for field in result["fields"]],
            ["标题", "发布时间"],
        )

    def test_valid_boundary_limits(self):
        for origin in ("http://127.0.0.1:49152", "http://127.0.0.1:65535"):
            with self.subTest(origin=origin):
                spec = make_spec()
                spec["origin"] = origin
                validate_frame_job(spec)

        for site_id in ("abc", "S" * 64):
            with self.subTest(siteIdLength=len(site_id)):
                spec = make_spec()
                spec["siteId"] = site_id
                validate_frame_job(spec)

        for task_id in ("a", "A" + "b" * 95):
            with self.subTest(sourceTaskIdLength=len(task_id)):
                spec = make_spec()
                spec["sourceTaskId"] = task_id
                validate_frame_job(spec)

        for name in ("名", "N" * 80):
            with self.subTest(nameLength=len(name)):
                spec = make_spec()
                spec["name"] = name
                validate_frame_job(spec)

        for revision in ("0" * 64, "f" * 64, "0123456789abcdef" * 4):
            with self.subTest(revision=revision[:4]):
                spec = make_spec()
                spec["framePlan"]["revision"] = revision
                validate_frame_job(spec)

        path_160 = "/" + "a" * 154 + ".html"
        self.assertEqual(len(path_160), 160)
        spec = make_spec()
        spec["paths"] = [path_160]
        spec["framePlan"]["frame"]["target"] = path_160
        validate_frame_job(spec)

        parent_160 = "/" + "p" * 154 + ".html"
        spec = make_spec()
        spec["framePlan"]["parentPath"] = parent_160
        validate_frame_job(spec)

        spec = make_spec()
        spec["framePlan"]["frame"]["name"] = "框" * 40
        spec["framePlan"]["frame"]["selector"] = "iframe#" + "a" * 33
        spec["list"] = "article." + "a" * 33
        spec["framePlan"]["list"] = "article." + "a" * 33
        validate_frame_job(spec)

        spec = make_spec()
        spec["list"] = "section.item-list"
        spec["framePlan"]["list"] = "section.item-list"
        spec["framePlan"]["frame"]["selector"] = "iframe.frame-box"
        six_fields = [
            {"name": "字" * 40, "selector": "h1.f1"},
            {"name": "字段二", "selector": "h2.f2"},
            {"name": "字段三", "selector": "h3.f3"},
            {"name": "字段四", "selector": "h4.f4"},
            {"name": "字段五", "selector": "p.f5"},
            {"name": "字段六", "selector": "time.f6"},
        ]
        spec["framePlan"]["availableFields"] = six_fields
        spec["fields"] = [dict(field) for field in six_fields]
        result = validate_frame_job(spec)
        self.assertEqual(len(result["framePlan"]["availableFields"]), 6)
        self.assertEqual(len(result["fields"]), 6)

    def test_valid_list_tags_selectors_and_name_characters(self):
        for name in (
            "Item List 2026 A",
            "商品 列表_01",
            "A_1.B-2 商品",
            "作者信息",
            "\u3400 名称",
            "\u9fff-1.A_b",
        ):
            with self.subTest(name=name):
                spec = make_spec()
                spec["name"] = name
                spec["framePlan"]["frame"]["name"] = "内容_框-1.A"
                spec["framePlan"]["availableFields"][0]["name"] = "标题_1.A-2"
                spec["fields"][0]["name"] = "标题_1.A-2"
                validate_frame_job(spec)

        for tag in ("h1", "h2", "h3", "h4", "h5", "h6", "p", "span", "strong", "time"):
            with self.subTest(tag=tag):
                spec = make_spec()
                selector = f"{tag}.field_1-x"
                spec["framePlan"]["availableFields"][0]["selector"] = selector
                spec["fields"][0]["selector"] = selector
                validate_frame_job(spec)

        for frame_selector in ("iframe#content", "iframe.content", "iframe._x-1"):
            with self.subTest(frameSelector=frame_selector):
                spec = make_spec()
                spec["framePlan"]["frame"]["selector"] = frame_selector
                validate_frame_job(spec)

        for tag in ("article", "section", "div", "li", "tr"):
            with self.subTest(listTag=tag):
                spec = make_spec()
                list_selector = f"{tag}.item-list"
                spec["list"] = list_selector
                spec["framePlan"]["list"] = list_selector
                if tag == "tr":
                    selectors = (
                        "td.cell-title",
                        "td.cell-price",
                        "td._cell-date",
                    )
                else:
                    selectors = (
                        "h1.field-title",
                        "p.field-price",
                        "time.field-date",
                    )
                spec["framePlan"]["availableFields"] = [
                    {"name": "标题", "selector": selectors[0]},
                    {"name": "价格", "selector": selectors[1]},
                    {"name": "发布时间", "selector": selectors[2]},
                ]
                spec["fields"] = [
                    {"name": "标题", "selector": selectors[0]},
                    {"name": "发布时间", "selector": selectors[2]},
                ]
                validate_frame_job(spec)

    def test_validate_returns_alias_free_deep_clone(self):
        spec = make_spec()
        spec["fields"][0] = spec["framePlan"]["availableFields"][0]
        result = validate_frame_job(spec)
        expected = copy.deepcopy(spec)

        self.assertIsNot(result, spec)
        self.assertIsNot(result["paths"], spec["paths"])
        self.assertIsNot(result["fields"], spec["fields"])
        self.assertIsNot(result["fields"][0], spec["fields"][0])
        self.assertIsNot(result["framePlan"], spec["framePlan"])
        self.assertIsNot(result["framePlan"]["frame"], spec["framePlan"]["frame"])
        self.assertIsNot(
            result["framePlan"]["availableFields"],
            spec["framePlan"]["availableFields"],
        )
        self.assertIsNot(
            result["framePlan"]["availableFields"][0],
            spec["framePlan"]["availableFields"][0],
        )
        self.assertIsNot(
            result["fields"][0],
            result["framePlan"]["availableFields"][0],
        )

        spec["name"] = "changed"
        spec["paths"][0] = "/changed.html"
        spec["framePlan"]["revision"] = "0" * 64
        spec["framePlan"]["availableFields"][0]["name"] = "改动"
        spec["fields"][0]["selector"] = "p.changed"
        self.assertEqual(result, expected)

        result_before_mutation = copy.deepcopy(result)
        result["paths"].append("/extra.html")
        result["fields"][0]["name"] = "换名"
        result["framePlan"]["frame"]["name"] = "改框"
        result["framePlan"]["availableFields"][0]["selector"] = "p.other"
        self.assertEqual(
            result["framePlan"]["availableFields"][1],
            result_before_mutation["framePlan"]["availableFields"][1],
        )
        self.assertNotEqual(result["fields"][0], result["framePlan"]["availableFields"][0])

        another = validate_frame_job(make_spec())
        self.assertIsNot(another, result)
        self.assertIsNot(another["fields"], result["fields"])
        self.assertIsNot(another["framePlan"], result["framePlan"])


class ValidateFailureTests(ShapeTestCase):
    def test_rejects_non_dict_top_level_and_bad_top_key_types(self):
        class DictSubclass(dict):
            pass

        for label, value in (
            ("none", None),
            ("list", []),
            ("tuple", ()),
            ("str", "spec"),
            ("int", 1),
            ("bool", True),
            ("dict-subclass", DictSubclass(make_spec())),
        ):
            with self.subTest(case=label):
                self.assertInvalidJob(value)

        spec = make_spec()
        spec[1] = spec.pop("name")
        self.assertInvalidJob(spec)

    def test_rejects_missing_and_unknown_top_level_keys(self):
        for key in list(make_spec().keys()):
            with self.subTest(missingKey=key):
                spec = make_spec()
                del spec[key]
                self.assertInvalidJob(spec)

        for key, value in (
            ("extra", 1),
            ("frame", {}),
            ("listCopy", "article.item-card"),
            ("notes", None),
        ):
            with self.subTest(extraKey=key):
                spec = make_spec()
                spec[key] = value
                self.assertInvalidJob(spec)

    def test_rejects_bad_engine_format_timeout_and_authorized(self):
        cases = [
            ("engine", "Static-frame"),
            ("engine", "static_frame"),
            ("engine", ""),
            ("engine", None),
            ("engine", 1),
            ("format", "declared_frame"),
            ("format", "DECLARED-FRAME"),
            ("format", ""),
            ("format", None),
            ("format", 1),
            ("timeoutMs", 2499),
            ("timeoutMs", 2501),
            ("timeoutMs", 0),
            ("timeoutMs", -2500),
            ("timeoutMs", 2500.0),
            ("timeoutMs", "2500"),
            ("timeoutMs", True),
            ("timeoutMs", False),
            ("timeoutMs", None),
            ("timeoutMs", [2500]),
            ("authorized", False),
            ("authorized", 1),
            ("authorized", 0),
            ("authorized", "true"),
            ("authorized", None),
            ("authorized", [True]),
        ]
        for field, value in cases:
            with self.subTest(field=field, value=value):
                spec = make_spec()
                spec[field] = value
                self.assertInvalidJob(spec)

    def test_rejects_bad_origin_protocol_host_and_port(self):
        bad_origins = [
            "",
            "http://127.0.0.1:49151",
            "http://127.0.0.1:65536",
            "http://127.0.0.1:4915",
            "http://127.0.0.1:491520",
            "http://127.0.0.1:049152",
            "http://127.0.0.1:50000/",
            "http://127.0.0.1:50000/path",
            "http://127.0.0.1:50000?x=1",
            "http://127.0.0.1:50000#x",
            "http://127.0.0.1:50000\n",
            "http://127.0.0.1: 50000",
            "http://127.0.0.1:",
            "http://127.0.0.1:５００００",
            "http://127.0.0.1:5000a",
            "https://127.0.0.1:50000",
            "HTTP://127.0.0.1:50000",
            "http://localhost:50000",
            "http://127.0.0.2:50000",
            "http://127.0.0.1.evil:50000",
            "http://user@127.0.0.1:50000",
            "http://[::1]:50000",
            "127.0.0.1:50000",
            "//127.0.0.1:50000",
            None,
            50000,
            ["http://127.0.0.1:50000"],
        ]
        for value in bad_origins:
            with self.subTest(index=bad_origins.index(value), value=value):
                spec = make_spec()
                spec["origin"] = value
                self.assertInvalidJob(spec)

    def test_rejects_bad_site_id_and_source_task_id(self):
        for site_id in (
            "",
            "ab",
            "a" * 65,
            "ab c",
            "abc/",
            "abc.",
            "中文名",
            "abc\n",
            "abc$",
            " abc",
            None,
            123,
            ["abc"],
        ):
            with self.subTest(siteId=site_id):
                spec = make_spec()
                spec["siteId"] = site_id
                self.assertInvalidJob(spec)

        for task_id in (
            "",
            "_abc",
            "-abc",
            "a" * 97,
            "a b",
            "a/b",
            "a.b",
            "任务1",
            "a\n",
            "a$",
            None,
            123,
            ["a"],
        ):
            with self.subTest(sourceTaskId=task_id):
                spec = make_spec()
                spec["sourceTaskId"] = task_id
                self.assertInvalidJob(spec)

    def test_rejects_bad_top_level_name_types_limits_and_characters(self):
        bad_names = [
            None,
            1,
            True,
            ["名称"],
            {"name": "x"},
            "",
            "a" * 81,
            "名" * 81,
            " leading",
            "trailing ",
            " ",
            "  ",
            "a\u3000",
            "\u3000a",
            "bad\nname",
            "bad\tname",
            "bad\x00name",
            "emoji😀",
            "café",
            "кириллица",
            "a\u200bb",
        ]
        for index, value in enumerate(bad_names):
            with self.subTest(index=index, value=value):
                spec = make_spec()
                spec["name"] = value
                self.assertInvalidJob(spec)

    def test_rejects_network_markup_punctuation_and_extra_unicode_in_labels(self):
        network_markup_and_punctuation = [
            "Item List 2026 (A)",
            "A/B & C",
            "http://evil.test",
            "https://127.0.0.1:50000/a.html",
            "http://127.0.0.1:50000",
            "//evil.test/path",
            "www.evil.test/a",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "<script>alert(1)</script>",
            "<img src=x onerror=alert(1)>",
            "<iframe src=//evil.test>",
            "<b>标题</b>",
            "a\" onclick=\"x",
            "a' onmouseover='x",
            "a&b",
            "foo=bar",
            "a;b",
            "a,b",
            "a:b",
            "a@b",
            "a|b",
            "a~b",
            "a[b]",
            "a{b}",
            "a^b",
            "a%b",
            "a$b",
            "a#b",
            "a?b",
            "a!b",
            "a*b",
            "a+b",
            "a\\b",
            "商品（测试）",
            "商品，列表",
            "商品：列表",
            "商品！列表",
            "商品？列表",
            "商品·列表",
            "商品—列表",
            "商品。列表",
        ]
        extra_unicode = [
            "\u33ff",
            "\ua000",
            "\uf900",
            "\u2f800",
            "\U00020000",
            "\U0002f800",
            "café",
            "e\u0301",
            "кириллица",
            "ひらがな",
            "한글",
            "اسم",
            "ＡＢＣ１２３",
            "a\u200bb",
            "a\u200db",
            "❤\ufe0f",
            "👨‍👩‍👧‍👦",
            "🇨🇳",
            "bad\ud800name",
        ]

        def set_top(spec, value):
            spec["name"] = value

        def set_frame(spec, value):
            spec["framePlan"]["frame"]["name"] = value

        def set_field(spec, value):
            spec["framePlan"]["availableFields"][0]["name"] = value
            spec["fields"][0]["name"] = value

        placements = (
            ("top", set_top),
            ("frame", set_frame),
            ("field", set_field),
        )
        for placement, setter in placements:
            for index, value in enumerate(network_markup_and_punctuation):
                with self.subTest(placement=placement, group="network-markup", index=index):
                    spec = make_spec()
                    setter(spec, value)
                    self.assertInvalidJob(spec)

            for index, value in enumerate(extra_unicode):
                with self.subTest(placement=placement, group="extra-unicode", index=index):
                    spec = make_spec()
                    setter(spec, value)
                    self.assertInvalidJob(spec)

    def test_rejects_reserved_and_prototype_names_in_every_name_slot(self):
        reserved = [
            "__proto__",
            "prototype",
            "constructor",
            "__PROTO__",
            "Constructor",
            "toString",
            "hasOwnProperty",
            "__defineGetter__",
        ]

        def set_top(spec, value):
            spec["name"] = value

        def set_frame(spec, value):
            spec["framePlan"]["frame"]["name"] = value

        def set_field(spec, value):
            spec["framePlan"]["availableFields"][0]["name"] = value
            spec["fields"][0]["name"] = value

        placements = (
            ("top", set_top),
            ("frame", set_frame),
            ("field", set_field),
        )
        for placement, setter in placements:
            for value in reserved:
                with self.subTest(placement=placement, value=value):
                    spec = make_spec()
                    setter(spec, value)
                    self.assertInvalidJob(spec)

        spec = make_spec()
        spec["framePlan"]["availableFields"][1]["name"] = "__proto__"
        self.assertInvalidJob(spec)

    def test_rejects_sensitive_words_in_all_names(self):
        sensitive_words = [
            "password",
            "Password",
            "passwd",
            "pass-word",
            "pass_word",
            "pass word",
            "credential",
            "credentials",
            "username",
            "user_name",
            "session",
            "Session-ID",
            "token",
            "secret",
            "account",
            "cookie",
            "authorization",
            "authorisation",
            "api-key",
            "api_key",
            "api key",
            "apiKey",
            "private-key",
            "private_key",
            "privateKey",
            "access-key",
            "captcha",
            "login",
            "密码",
            "我的密码",
            "密 码",
            "账号",
            "帐号",
            "账户",
            "帐户",
            "密钥",
            "凭据",
            "凭证",
            "口令",
            "验证码",
            "我的 验证码",
            "令牌",
            "授权",
            "登录",
        ]

        def set_top(spec, value):
            spec["name"] = value

        def set_frame(spec, value):
            spec["framePlan"]["frame"]["name"] = value

        def set_field(spec, value):
            spec["framePlan"]["availableFields"][0]["name"] = value
            spec["fields"][0]["name"] = value

        placements = (
            ("top", set_top),
            ("frame", set_frame),
            ("field", set_field),
        )
        for placement, setter in placements:
            for value in sensitive_words:
                with self.subTest(placement=placement, value=value):
                    spec = make_spec()
                    setter(spec, value)
                    self.assertInvalidJob(spec)

        spec = make_spec()
        spec["framePlan"]["availableFields"][1]["name"] = "API Key"
        self.assertInvalidJob(spec)

    def test_rejects_sensitive_words_in_declared_and_parent_paths(self):
        path_tokens = [
            "password",
            "Password",
            "passwd",
            "pass-word",
            "pass_word",
            "credential",
            "credentials",
            "username",
            "user_name",
            "session",
            "Session-ID",
            "token",
            "secret",
            "account",
            "cookie",
            "authorization",
            "authorisation",
            "api-key",
            "api_key",
            "apiKey",
            "privateKey",
            "access-key",
            "captcha",
            "login",
        ]
        for token in path_tokens:
            with self.subTest(placement="target", token=token):
                path = f"/frames/{token}.html"
                spec = make_spec()
                spec["paths"] = [path]
                spec["framePlan"]["frame"]["target"] = path
                self.assertInvalidJob(spec)

            with self.subTest(placement="parent", token=token):
                path = f"/pages/{token}.html"
                spec = make_spec()
                spec["framePlan"]["parentPath"] = path
                self.assertInvalidJob(spec)

    def test_rejects_bad_path_values_in_all_path_slots(self):
        bad_paths = [
            "",
            "a.html",
            "//a.html",
            "///a.html",
            "/a//b.html",
            "/a/../b.html",
            "/../a.html",
            "/a/./b.html",
            "/a/b/..",
            "/a/.../b.html",
            "/a%2ehtml",
            "/a%2Fb.html",
            "/a%20b.html",
            "/a.html?x=1",
            "/a.html?",
            "/a.html#frag",
            "/a.html#",
            "/a.html/extra",
            "/a/b.html/",
            "/a/b",
            "/a/b.HTML",
            "/a.HTML",
            "/a b.html",
            "/a\\b.html",
            "/a/b\\c.html",
            "http://127.0.0.1:50000/a.html",
            "https://example.test/a.html",
            "javascript:alert(1)",
            "/a.html\x00",
            "/a.html\n",
            "/a.html\r",
            "/a/b.html\t",
            "/商品.html",
            "/a/b.js",
            "/.html",
            "/a(b).html",
            "/a+b.html",
            "/a/b:c.html",
            "/" + "a" * 155 + ".html",
        ]
        for index, bad_path in enumerate(bad_paths):
            with self.subTest(placement="target", index=index):
                spec = make_spec()
                spec["paths"] = [bad_path]
                spec["framePlan"]["frame"]["target"] = bad_path
                self.assertInvalidJob(spec)

            with self.subTest(placement="parent", index=index):
                spec = make_spec()
                spec["framePlan"]["parentPath"] = bad_path
                self.assertInvalidJob(spec)

            with self.subTest(placement="declared-paths", index=index):
                spec = make_spec()
                spec["paths"] = [bad_path]
                self.assertInvalidJob(spec)

        for bad_value in (None, 1, True, ["/a.html"], {"path": "/a.html"}):
            with self.subTest(parentNonString=type(bad_value).__name__):
                spec = make_spec()
                spec["framePlan"]["parentPath"] = bad_value
                self.assertInvalidJob(spec)

            with self.subTest(targetNonString=type(bad_value).__name__):
                spec = make_spec()
                spec["paths"] = [bad_value]
                spec["framePlan"]["frame"]["target"] = bad_value
                self.assertInvalidJob(spec)

    def test_rejects_bad_paths_shape_and_target_identity(self):
        for paths in (
            ("/frames/list.html",),
            {"/frames/list.html"},
            "/frames/list.html",
            None,
            123,
            {},
        ):
            with self.subTest(pathsType=type(paths).__name__):
                spec = make_spec()
                spec["paths"] = paths
                self.assertInvalidJob(spec)

        for paths in (
            [],
            ["/frames/list.html", "/frames/list.html"],
            ["/frames/list.html", "/frames/other.html"],
            ["/pages/parent.html"],
            ["/frames/other.html"],
            [123],
        ):
            with self.subTest(paths=paths):
                spec = make_spec()
                spec["paths"] = paths
                self.assertInvalidJob(spec)

        spec = make_spec()
        spec["framePlan"]["parentPath"] = spec["framePlan"]["frame"]["target"]
        self.assertInvalidJob(spec)

        spec = make_spec()
        spec["paths"] = ["/pages/other.html"]
        spec["framePlan"]["frame"]["target"] = "/frames/other.html"
        self.assertInvalidJob(spec)

    def test_rejects_bad_revision_values(self):
        bad_revisions = [
            "A" * 64,
            "a" * 63,
            "a" * 65,
            "g" * 64,
            " " + "a" * 63,
            "a" * 63 + "\n",
            "0x" + "a" * 62,
            "",
            "0" * 63 + "G",
            None,
            123,
            b"a" * 64,
            ["a" * 64],
        ]
        for index, value in enumerate(bad_revisions):
            with self.subTest(index=index, value=value):
                spec = make_spec()
                spec["framePlan"]["revision"] = value
                self.assertInvalidJob(spec)

    def test_rejects_bad_frame_shape_name_and_selector(self):
        for bad_frame in (None, [], "frame", 1):
            with self.subTest(frameType=type(bad_frame).__name__):
                spec = make_spec()
                spec["framePlan"]["frame"] = bad_frame
                self.assertInvalidJob(spec)

        for key in ("name", "selector", "target"):
            with self.subTest(missingFrameKey=key):
                spec = make_spec()
                del spec["framePlan"]["frame"][key]
                self.assertInvalidJob(spec)

        spec = make_spec()
        spec["framePlan"]["frame"]["extra"] = "x"
        self.assertInvalidJob(spec)

        for value in (
            "",
            "框" * 41,
            " 框",
            "框 ",
            "bad😀",
            None,
            123,
            True,
        ):
            with self.subTest(frameName=value):
                spec = make_spec()
                spec["framePlan"]["frame"]["name"] = value
                self.assertInvalidJob(spec)

        for bad_target in (
            None,
            1,
            True,
            ["/frames/list.html"],
            {"path": "/frames/list.html"},
        ):
            with self.subTest(frameTargetType=type(bad_target).__name__):
                spec = make_spec()
                spec["framePlan"]["frame"]["target"] = bad_target
                self.assertInvalidJob(spec)

        bad_selectors = [
            "",
            "iframe",
            "iframe#",
            "iframe.",
            "iframe.a.b",
            "iframe#a#b",
            "iframe#1bad",
            "iframe#-bad",
            "iframe #a",
            "iframe. a",
            "iframe[a]",
            "iframe[#a]",
            "div#a",
            "IFRAME#a",
            "iframe#a > b",
            "iframe#a\n",
            "iframe.a b",
            "iframe." + "a" * 34,
            "iframe#" + "a" * 34,
            "iframe.中文",
            "iframe#😀",
            "http://127.0.0.1:50000/a.html",
            "https://evil.test/frame",
            "javascript:alert(1)",
            "<script>alert(1)</script>",
            "<iframe src=x>",
            None,
            1,
            ["iframe#a"],
        ]
        for value in bad_selectors:
            with self.subTest(selector=value):
                spec = make_spec()
                spec["framePlan"]["frame"]["selector"] = value
                self.assertInvalidJob(spec)

    def test_rejects_bad_list_selectors_and_top_plan_mismatch(self):
        bad_lists = [
            "",
            "article",
            "article.",
            "article.1x",
            "article.-x",
            "article.x.y",
            "article.x y",
            "article#x",
            "article.x>p",
            "script.x",
            "table.row",
            "Article.x",
            "article.x\n",
            "article.x ",
            "li." + "a" * 34,
            "tr.td.x",
            "div..x",
            "tr",
            "article.中文",
            "div.😀",
            "article.http://evil.test",
            "http://evil.test",
            "<script>alert(1)</script>",
            None,
            1,
            ["article.x"],
        ]
        for value in bad_lists:
            with self.subTest(placement="plan", value=value):
                spec = make_spec()
                spec["framePlan"]["list"] = value
                self.assertInvalidJob(spec)

            with self.subTest(placement="top", value=value):
                spec = make_spec()
                spec["list"] = value
                self.assertInvalidJob(spec)

        spec = make_spec()
        spec["list"] = "article.other"
        self.assertInvalidJob(spec)

        spec = make_spec()
        spec["framePlan"]["list"] = "article.other"
        self.assertInvalidJob(spec)

        spec = make_spec()
        spec["list"] = "section.item-card"
        self.assertInvalidJob(spec)

    def test_rejects_sensitive_words_in_all_selectors(self):
        sensitive_frame_selectors = [
            "iframe.token",
            "iframe#token",
            "iframe.cookie",
            "iframe#password",
            "iframe.secret",
            "iframe#session",
            "iframe.api-key",
            "iframe#account",
            "iframe.user_name",
            "iframe.private_key",
            "iframe#authorization",
            "iframe.login",
            "iframe#captcha",
            "iframe.verification-code",
        ]
        for selector in sensitive_frame_selectors:
            with self.subTest(kind="frame", selector=selector):
                spec = make_spec()
                spec["framePlan"]["frame"]["selector"] = selector
                self.assertInvalidJob(spec)

        list_cases = [
            ("article.cookie", make_spec),
            ("section.token", make_spec),
            ("div.cookie", make_spec),
            ("div.password", make_spec),
            ("li.session", make_spec),
            ("article.secret", make_spec),
            ("article.account", make_spec),
            ("article.api-key", make_spec),
            ("article.user_name", make_spec),
            ("article.authorization", make_spec),
            ("div.credential", make_spec),
            ("li.verification-code", make_spec),
            ("section.login", make_spec),
            ("tr.cookie", make_tr_spec),
            ("tr.token", make_tr_spec),
            ("tr.password", make_tr_spec),
            ("tr.session", make_tr_spec),
            ("tr.account", make_tr_spec),
            ("tr.api-key", make_tr_spec),
            ("tr.verification-code", make_tr_spec),
        ]
        for selector, factory in list_cases:
            for placement in ("plan", "top", "both"):
                with self.subTest(kind="list", placement=placement, selector=selector):
                    spec = factory()
                    if placement in ("plan", "both"):
                        spec["framePlan"]["list"] = selector
                    if placement in ("top", "both"):
                        spec["list"] = selector
                    self.assertInvalidJob(spec)

        sensitive_normal_field_selectors = [
            "p.password",
            "h1.token",
            "h2.cookie",
            "span.secret",
            "strong.session",
            "time.account",
            "p.api-key",
            "h3.private_key",
            "h4.user_name",
            "h5.authorization",
            "h6.credential",
            "p.login",
            "p.captcha",
            "p.verification-code",
        ]
        for selector in sensitive_normal_field_selectors:
            with self.subTest(kind="field-normal", selector=selector):
                spec = make_spec()
                spec["framePlan"]["availableFields"][0]["selector"] = selector
                spec["fields"][0]["selector"] = selector
                self.assertInvalidJob(spec)

        sensitive_tr_field_selectors = [
            "td.password",
            "td.token",
            "td.cookie",
            "td.secret",
            "td.session",
            "td.account",
            "td.api-key",
            "td.private_key",
            "td.user_name",
            "td.authorization",
            "td.credential",
            "td.login",
            "td.captcha",
            "td.verification-code",
        ]
        for selector in sensitive_tr_field_selectors:
            with self.subTest(kind="field-tr", selector=selector):
                spec = make_tr_spec()
                spec["framePlan"]["availableFields"][0]["selector"] = selector
                spec["fields"][0]["selector"] = selector
                self.assertInvalidJob(spec)

        spec = make_spec()
        spec["framePlan"]["availableFields"][1]["selector"] = "p.password"
        self.assertInvalidJob(spec)

        spec = make_tr_spec()
        spec["framePlan"]["availableFields"][1]["selector"] = "td.token"
        self.assertInvalidJob(spec)

    def test_rejects_bad_available_fields_shape_and_counts(self):
        spec = make_spec()
        spec["framePlan"]["availableFields"] = tuple(spec["framePlan"]["availableFields"])
        self.assertInvalidJob(spec)

        for value in (None, {}, "fields", 1):
            with self.subTest(availableFieldsType=type(value).__name__):
                spec = make_spec()
                spec["framePlan"]["availableFields"] = value
                self.assertInvalidJob(spec)

        spec = make_spec()
        spec["framePlan"]["availableFields"] = []
        self.assertInvalidJob(spec)

        spec = make_spec()
        seven = [
            {"name": f"字段{i}", "selector": f"p.f{i}"}
            for i in range(1, 8)
        ]
        spec["framePlan"]["availableFields"] = seven
        spec["fields"] = [dict(seven[0])]
        self.assertInvalidJob(spec)

        for bad_entry in ("x", None, 1, ["标题", "h2.title"], ("标题", "h2.title")):
            with self.subTest(entryType=type(bad_entry).__name__):
                spec = make_spec()
                spec["framePlan"]["availableFields"][0] = bad_entry
                self.assertInvalidJob(spec)

        for bad_entry in (
            {"name": "标题"},
            {"selector": "h2.title"},
            {"name": "标题", "selector": "h2.title", "alias": "title"},
            {"name": "标题", "selector": "h2.title", "expr": ".title"},
            {"name": None, "selector": "h2.title"},
            {"name": 1, "selector": "h2.title"},
            {"name": True, "selector": "h2.title"},
            {"name": "标题", "selector": None},
            {"name": "标题", "selector": 1},
            {"name": "标题", "selector": ["h2.title"]},
        ):
            with self.subTest(entry=bad_entry):
                spec = make_spec()
                spec["framePlan"]["availableFields"][0] = dict(bad_entry)
                self.assertInvalidJob(spec)

        for bad_name in (
            "",
            "字" * 41,
            " 字段",
            "字段 ",
            "bad😀",
            "bad\nname",
            "我的密码",
        ):
            with self.subTest(fieldName=bad_name):
                spec = make_spec()
                spec["framePlan"]["availableFields"][0]["name"] = bad_name
                spec["fields"][0]["name"] = bad_name
                self.assertInvalidJob(spec)

    def test_rejects_duplicate_available_field_names_and_selectors(self):
        spec = make_spec()
        spec["framePlan"]["availableFields"][1]["name"] = "标题"
        self.assertInvalidJob(spec)

        spec = make_spec()
        spec["framePlan"]["availableFields"][1]["selector"] = "h2.title"
        self.assertInvalidJob(spec)

        spec = make_spec()
        spec["framePlan"]["availableFields"][1] = dict(
            spec["framePlan"]["availableFields"][0]
        )
        self.assertInvalidJob(spec)

        spec = make_spec()
        spec["framePlan"]["availableFields"][2]["name"] = "价格"
        self.assertInvalidJob(spec)

    def test_rejects_bad_field_selectors_and_type_correspondence(self):
        bad_normal_selectors = [
            "",
            "h1",
            "h0.x",
            "h7.x",
            "a.x",
            "H1.x",
            "h1.1x",
            "h1.-x",
            "h1.x.y",
            "h1.x y",
            "h1.x > span.y",
            "h1#x",
            "h1.x[y]",
            "h1 .x",
            " h1.x",
            "h1.x\n",
            "h1." + "a" * 34,
            "td.cell",
            "TD.cell",
            "iframe#x",
            "article.item",
            "p.x, span.y",
            "p.x:first-child",
            "p.x:hover",
            "p.中文",
            "p.😀",
            "p.<script>",
            "http://evil.test",
            "<script>alert(1)</script>",
            "p.password",
            None,
            1,
        ]
        for value in bad_normal_selectors:
            with self.subTest(listType="normal", selector=value):
                spec = make_spec()
                spec["framePlan"]["availableFields"][0]["selector"] = value
                spec["fields"][0]["selector"] = value
                self.assertInvalidJob(spec)

        bad_tr_selectors = [
            "",
            "td",
            "td.1x",
            "td.-x",
            "td.x.y",
            "td.x y",
            "TD.x",
            "td.x > span.y",
            "td." + "a" * 34,
            "p.x",
            "h2.title",
            "span.price",
            "strong.x",
            "time.x",
            "div.x",
            "article.x",
            "iframe#x",
            "td.中文",
            "td.😀",
            "td.<script>",
            "http://evil.test",
            "td.password",
            None,
            1,
        ]
        for value in bad_tr_selectors:
            with self.subTest(listType="tr", selector=value):
                spec = make_tr_spec()
                spec["framePlan"]["availableFields"][0]["selector"] = value
                spec["fields"][0]["selector"] = value
                self.assertInvalidJob(spec)

    def test_rejects_fields_not_ordered_subsequence_or_forged(self):
        base = make_spec()
        available = base["framePlan"]["availableFields"]
        cases = [
            ("empty", []),
            ("tuple", (dict(available[0]),)),
            ("dict", {0: dict(available[0])}),
            ("none", None),
            ("string", "标题"),
            ("non-dict-entry", ["标题"]),
            ("duplicate", [dict(available[0]), dict(available[0])]),
            ("reversed-first-two", [dict(available[1]), dict(available[0])]),
            ("reversed-ends", [dict(available[2]), dict(available[0])]),
            (
                "changed-selector",
                [{"name": "标题", "selector": "p.title"}],
            ),
            (
                "changed-name",
                [{"name": "题目", "selector": "h2.title"}],
            ),
            (
                "trailing-space-name",
                [{"name": "标题 ", "selector": "h2.title"}],
            ),
            (
                "unknown-field",
                [{"name": "未知", "selector": "p.unknown"}],
            ),
            (
                "alias-key",
                [{"name": "标题", "selector": "h2.title", "alias": "t"}],
            ),
            (
                "expression-key",
                [{"name": "标题", "selector": "h2.title", "expr": ".title"}],
            ),
            (
                "missing-selector",
                [{"name": "标题"}],
            ),
            (
                "missing-name",
                [{"selector": "h2.title"}],
            ),
            (
                "valid-plus-out-of-order",
                [dict(available[0]), dict(available[1]), dict(available[2]), dict(available[0])],
            ),
            (
                "gap-then-repeat",
                [dict(available[0]), dict(available[2]), dict(available[0])],
            ),
            (
                "non-string-name",
                [{"name": 1, "selector": "h2.title"}],
            ),
            (
                "non-string-selector",
                [{"name": "标题", "selector": None}],
            ),
        ]
        for label, fields in cases:
            with self.subTest(case=label):
                spec = make_spec()
                spec["fields"] = fields
                self.assertInvalidJob(spec)

        for combo in ((1, 0), (2, 1), (2, 0), (0, 2, 1), (1, 0, 2)):
            with self.subTest(swappedCombo=combo):
                spec = make_spec()
                spec["fields"] = [dict(available[i]) for i in combo]
                self.assertInvalidJob(spec)

    def test_rejects_nested_unknown_missing_keys_and_container_types(self):
        for key in ("parentPath", "revision", "frame", "list", "availableFields"):
            with self.subTest(missingPlanKey=key):
                spec = make_spec()
                del spec["framePlan"][key]
                self.assertInvalidJob(spec)

        spec = make_spec()
        spec["framePlan"]["extra"] = None
        self.assertInvalidJob(spec)

        for value in (None, [], "plan", 1):
            with self.subTest(framePlanType=type(value).__name__):
                spec = make_spec()
                spec["framePlan"] = value
                self.assertInvalidJob(spec)

    def test_rejects_subclasses_of_plain_data_containers_and_strings(self):
        class DictSubclass(dict):
            pass

        class ListSubclass(list):
            pass

        class StrSubclass(str):
            pass

        mutators = [
            ("top", lambda spec: DictSubclass(spec)),
            (
                "paths",
                lambda spec: {**spec, "paths": ListSubclass(spec["paths"])},
            ),
            (
                "fields",
                lambda spec: {**spec, "fields": ListSubclass(spec["fields"])},
            ),
            (
                "framePlan",
                lambda spec: {**spec, "framePlan": DictSubclass(spec["framePlan"])},
            ),
            (
                "frame",
                lambda spec: {
                    **spec,
                    "framePlan": {
                        **spec["framePlan"],
                        "frame": DictSubclass(spec["framePlan"]["frame"]),
                    },
                },
            ),
            (
                "availableFields",
                lambda spec: {
                    **spec,
                    "framePlan": {
                        **spec["framePlan"],
                        "availableFields": ListSubclass(
                            spec["framePlan"]["availableFields"]
                        ),
                    },
                },
            ),
            (
                "field-entry",
                lambda spec: {
                    **spec,
                    "framePlan": {
                        **spec["framePlan"],
                        "availableFields": [
                            DictSubclass(spec["framePlan"]["availableFields"][0]),
                            *spec["framePlan"]["availableFields"][1:],
                        ],
                    },
                },
            ),
            ("name-string", lambda spec: {**spec, "name": StrSubclass(spec["name"])}),
            (
                "engine-string",
                lambda spec: {**spec, "engine": StrSubclass(spec["engine"])},
            ),
        ]
        for label, mutator in mutators:
            with self.subTest(case=label):
                self.assertInvalidJob(mutator(make_spec()))


class ComposeSuccessTests(ShapeTestCase):
    def test_two_rows_three_columns_select_two_chinese_empty_order(self):
        spec = make_spec()
        rows = [
            ["冬季外套", "¥299", ""],
            ["", "¥88", "2026-12-24"],
        ]
        observed = make_observed(spec, rows=rows)
        result = compose_frame_records(spec, observed)

        self.assertEqual(
            result,
            [
                {"标题": "冬季外套", "发布时间": ""},
                {"标题": "", "发布时间": "2026-12-24"},
            ],
        )
        for record in result:
            self.assertEqual(list(record.keys()), ["标题", "发布时间"])
            self.assertNotIn("价格", record)

    def test_empty_rows_return_empty_list(self):
        spec = make_spec()
        observed = make_observed(spec, rows=[])
        result = compose_frame_records(spec, observed)
        self.assertEqual(result, [])
        self.assertIs(type(result), list)

    def test_legal_value_updates_are_reflected(self):
        spec = make_spec()
        first = compose_frame_records(
            spec,
            make_observed(spec, rows=[["旧标题", "¥10", "旧时间"]]),
        )
        second = compose_frame_records(
            spec,
            make_observed(
                spec,
                rows=[
                    ["新标题", "¥99", ""],
                    ["", "¥0", "新时间"],
                ],
            ),
        )
        self.assertEqual(first, [{"标题": "旧标题", "发布时间": "旧时间"}])
        self.assertEqual(
            second,
            [
                {"标题": "新标题", "发布时间": ""},
                {"标题": "", "发布时间": "新时间"},
            ],
        )
        self.assertNotEqual(first, second)

    def test_all_nonempty_ordered_subsequences_map_in_field_order(self):
        combinations = [
            (0,),
            (1,),
            (2,),
            (0, 1),
            (0, 2),
            (1, 2),
            (0, 1, 2),
        ]
        rows = [
            ["甲", "乙", "丙"],
            ["", "空二", ""],
        ]
        for combo in combinations:
            with self.subTest(combo=combo):
                spec = make_spec()
                available = spec["framePlan"]["availableFields"]
                spec["fields"] = [dict(available[index]) for index in combo]
                observed = make_observed(spec, rows=rows)
                result = compose_frame_records(spec, observed)
                expected = [
                    {available[index]["name"]: row[index] for index in combo}
                    for row in rows
                ]
                self.assertEqual(result, expected)
                for record in result:
                    self.assertEqual(
                        list(record.keys()),
                        [available[index]["name"] for index in combo],
                    )

    def test_tr_list_composes_with_td_fields(self):
        spec = make_tr_spec()
        rows = [
            ["苹果", "3", "红色"],
            ["", "0", ""],
        ]
        observed = make_observed(spec, rows=rows)
        result = compose_frame_records(spec, observed)
        self.assertEqual(
            result,
            [
                {"名称": "苹果", "备注": "红色"},
                {"名称": "", "备注": ""},
            ],
        )

    def test_values_preserve_whitespace_combining_marks_astral_and_emoji_sequences(self):
        spec = make_spec()
        available = spec["framePlan"]["availableFields"]
        spec["fields"] = [dict(available[index]) for index in range(3)]
        rows = [
            ["  前后空格  ", "e\u0301 组合", "😀𠀀"],
            ["line1\nline2", "tab\t值", "  "],
            ["👨‍👩‍👧‍👦", "🇨🇳👍🏽", "\u200d\u0301"],
        ]
        observed = make_observed(spec, rows=rows)
        result = compose_frame_records(spec, observed)
        expected = [
            {available[index]["name"]: row[index] for index in range(3)}
            for row in rows
        ]
        self.assertEqual(result, expected)

    def test_350_codepoint_limit_counts_unicode_codepoints(self):
        spec = make_spec()
        available = spec["framePlan"]["availableFields"]
        spec["fields"] = [dict(available[index]) for index in range(3)]
        rows = [["a" * 350, "中" * 350, "😀" * 350]]
        observed = make_observed(spec, rows=rows)
        result = compose_frame_records(spec, observed)
        self.assertEqual(
            result,
            [
                {
                    "标题": "a" * 350,
                    "价格": "中" * 350,
                    "发布时间": "😀" * 350,
                }
            ],
        )
        self.assertEqual(len(result[0]["发布时间"]), 350)

    def test_120_rows_are_accepted_at_the_limit(self):
        spec = make_spec()
        rows = [
            [f"标题{i}", f"未选价格{i}", ("😀" * 350 if i == 119 else "")]
            for i in range(120)
        ]
        observed = make_observed(spec, rows=rows)
        result = compose_frame_records(spec, observed)
        self.assertEqual(len(result), 120)
        self.assertEqual(result[0], {"标题": "标题0", "发布时间": ""})
        self.assertEqual(result[119], {"标题": "标题119", "发布时间": "😀" * 350})
        self.assertTrue(all(list(record.keys()) == ["标题", "发布时间"] for record in result))

    def test_compose_is_pure_and_outputs_do_not_alias_inputs_or_each_other(self):
        spec = make_spec()
        rows = [["甲", "¥1", ""]]
        observed = make_observed(spec, rows=rows)
        spec_before = copy.deepcopy(spec)
        observed_before = copy.deepcopy(observed)

        first = compose_frame_records(spec, observed)
        second = compose_frame_records(spec, observed)

        self.assertEqual(spec, spec_before)
        self.assertEqual(observed, observed_before)
        self.assertEqual(first, second)
        self.assertIsNot(first, second)
        self.assertIsNot(first[0], second[0])
        self.assertIsNot(first, observed["view"]["rows"])
        self.assertIsNot(first[0], observed["view"]["rows"][0])
        self.assertEqual(list(first[0].keys()), ["标题", "发布时间"])

        first[0]["标题"] = "改"
        first.append({"标题": "新增", "发布时间": ""})
        self.assertEqual(second, [{"标题": "甲", "发布时间": ""}])
        self.assertEqual(observed, observed_before)


class ComposeFailureTests(ShapeTestCase):
    def test_invalid_spec_raises_job_error_before_observed_validation(self):
        bad_specs = []
        spec = make_spec()
        spec["timeoutMs"] = True
        bad_specs.append(("timeout", spec))
        spec = make_spec()
        spec["extra"] = 1
        bad_specs.append(("unknown-key", spec))
        spec = make_spec()
        spec["fields"] = list(reversed(spec["fields"]))
        bad_specs.append(("fields-order", spec))
        spec = make_spec()
        spec["name"] = "password"
        bad_specs.append(("sensitive-name", spec))
        spec = make_spec()
        spec["framePlan"]["frame"]["selector"] = "iframe.token"
        bad_specs.append(("sensitive-frame-selector", spec))
        spec = make_spec()
        spec["list"] = "article.cookie"
        spec["framePlan"]["list"] = "article.cookie"
        bad_specs.append(("sensitive-list-both-equal", spec))
        spec = make_spec()
        spec["framePlan"]["availableFields"][0]["selector"] = "p.password"
        spec["fields"][0]["selector"] = "p.password"
        bad_specs.append(("sensitive-field-selector", spec))
        spec = make_tr_spec()
        spec["framePlan"]["availableFields"][0]["selector"] = "td.token"
        spec["fields"][0]["selector"] = "td.token"
        bad_specs.append(("sensitive-tr-field-selector", spec))

        for label, bad_spec in bad_specs:
            with self.subTest(case=label):
                with self.assertRaises(ValueError) as context:
                    compose_frame_records(bad_spec, None)
                self.assertEqual(context.exception.args, (JOB_ERROR,))

    def test_rejects_observed_top_level_and_identity_shape_errors(self):
        spec = make_spec()
        for bad_observed in (None, [], "observed", 1, True, ("x",)):
            with self.subTest(observedType=type(bad_observed).__name__):
                self.assertUnconfirmed(spec, bad_observed)

        for key in ("parentPath", "revision", "frame", "view"):
            with self.subTest(missingKey=key):
                observed = make_observed(spec)
                del observed[key]
                self.assertUnconfirmed(spec, observed)

        observed = make_observed(spec)
        observed["extra"] = 1
        self.assertUnconfirmed(spec, observed)

        observed = make_observed(spec)
        observed[1] = observed.pop("revision")
        self.assertUnconfirmed(spec, observed)

        for key in ("parentPath", "revision"):
            for bad_value in (None, 1, True, ["x"], {"x": 1}, b"x"):
                with self.subTest(key=key, badType=type(bad_value).__name__):
                    observed = make_observed(spec)
                    observed[key] = bad_value
                    self.assertUnconfirmed(spec, observed)

        for bad_frame in (None, [], "frame", 1):
            with self.subTest(frameType=type(bad_frame).__name__):
                observed = make_observed(spec)
                observed["frame"] = bad_frame
                self.assertUnconfirmed(spec, observed)

        for key in ("name", "selector", "target"):
            with self.subTest(missingFrameKey=key):
                observed = make_observed(spec)
                del observed["frame"][key]
                self.assertUnconfirmed(spec, observed)

        observed = make_observed(spec)
        observed["frame"]["extra"] = "x"
        self.assertUnconfirmed(spec, observed)

        for key in ("name", "selector", "target"):
            for bad_value in (None, 1, True, [], {}, b"x"):
                with self.subTest(frameKey=key, badType=type(bad_value).__name__):
                    observed = make_observed(spec)
                    observed["frame"][key] = bad_value
                    self.assertUnconfirmed(spec, observed)

    def test_rejects_observed_view_shape_and_type_errors(self):
        spec = make_spec()
        for bad_view in (None, [], "view", 1):
            with self.subTest(viewType=type(bad_view).__name__):
                observed = make_observed(spec)
                observed["view"] = bad_view
                self.assertUnconfirmed(spec, observed)

        for key in ("path", "list", "fields", "rows"):
            with self.subTest(missingViewKey=key):
                observed = make_observed(spec)
                del observed["view"][key]
                self.assertUnconfirmed(spec, observed)

        observed = make_observed(spec)
        observed["view"]["extra"] = None
        self.assertUnconfirmed(spec, observed)

        for key in ("path", "list"):
            for bad_value in (None, 1, True, ["x"], {"x": 1}, b"x"):
                with self.subTest(viewKey=key, badType=type(bad_value).__name__):
                    observed = make_observed(spec)
                    observed["view"][key] = bad_value
                    self.assertUnconfirmed(spec, observed)

        for field in ("fields", "rows"):
            with self.subTest(viewField=field, badType="tuple"):
                observed = make_observed(spec)
                observed["view"][field] = tuple(observed["view"][field])
                self.assertUnconfirmed(spec, observed)
            for bad_value in (None, {}, "x", 1):
                with self.subTest(viewField=field, badType=type(bad_value).__name__):
                    observed = make_observed(spec)
                    observed["view"][field] = bad_value
                    self.assertUnconfirmed(spec, observed)

    def test_rejects_changed_parent_revision_and_frame_evidence(self):
        spec = make_spec()
        for key, value in (
            ("parentPath", "/pages/other.html"),
            ("parentPath", "/pages/parent.html/"),
            ("revision", "f" * 64),
            ("revision", "0123456789abcdef" * 3 + "0123456789abcdee"),
            ("revision", ("0123456789abcdef" * 4).upper()),
            ("revision", ""),
        ):
            with self.subTest(identityKey=key, value=value):
                observed = make_observed(spec)
                observed[key] = value
                self.assertUnconfirmed(spec, observed)

        for key, value in (
            ("name", "另一个框架"),
            ("selector", "iframe#other"),
            ("selector", "iframe.token"),
            ("selector", "iframe.cookie"),
            ("target", "/frames/other.html"),
            ("target", "/pages/parent.html"),
        ):
            with self.subTest(frameKey=key, value=value):
                observed = make_observed(spec)
                observed["frame"][key] = value
                self.assertUnconfirmed(spec, observed)

    def test_rejects_changed_target_and_view_path(self):
        spec = make_spec()
        for path in (
            "/frames/other.html",
            "/pages/parent.html",
            "/frames/list.html/",
            "/frames/list.html?x=1",
            "",
        ):
            with self.subTest(viewPath=path):
                observed = make_observed(spec)
                observed["view"]["path"] = path
                self.assertUnconfirmed(spec, observed)

        observed = make_observed(spec)
        observed["frame"]["target"] = "/frames/other.html"
        observed["view"]["path"] = "/frames/other.html"
        self.assertUnconfirmed(spec, observed)

        observed = make_observed(spec)
        observed["frame"]["target"] = "/frames/other.html"
        self.assertUnconfirmed(spec, observed)

    def test_rejects_view_list_mismatch(self):
        spec = make_spec()
        for list_selector in (
            "article.other",
            "article.item-card ",
            "section.item-card",
            "tr.row-item",
            "article.item-card\n",
            "article.cookie",
            "article.token",
            "tr.cookie",
            "",
        ):
            with self.subTest(listSelector=list_selector):
                observed = make_observed(spec)
                observed["view"]["list"] = list_selector
                self.assertUnconfirmed(spec, observed)

    def test_rejects_view_fields_mismatch_or_forged_entries(self):
        spec = make_spec()
        available = spec["framePlan"]["availableFields"]
        field_cases = {
            "swapped": [
                dict(available[1]),
                dict(available[0]),
                dict(available[2]),
            ],
            "subset": [dict(available[0]), dict(available[2])],
            "single": [dict(available[0])],
            "duplicate": [
                dict(available[0]),
                dict(available[0]),
                dict(available[2]),
            ],
            "extra": [
                dict(available[0]),
                dict(available[1]),
                dict(available[2]),
                dict(available[0]),
            ],
            "empty": [],
            "changed-name": [
                {"name": "题目", "selector": "h2.title"},
                dict(available[1]),
                dict(available[2]),
            ],
            "changed-selector": [
                {"name": "标题", "selector": "p.title"},
                dict(available[1]),
                dict(available[2]),
            ],
            "sensitive-selector": [
                {"name": "标题", "selector": "p.password"},
                dict(available[1]),
                dict(available[2]),
            ],
            "alias-key": [
                {"name": "标题", "selector": "h2.title", "alias": "t"},
                dict(available[1]),
                dict(available[2]),
            ],
            "missing-key": [
                {"name": "标题"},
                dict(available[1]),
                dict(available[2]),
            ],
            "non-dict-entry": [
                "标题",
                dict(available[1]),
                dict(available[2]),
            ],
            "non-str-name": [
                {"name": 1, "selector": "h2.title"},
                dict(available[1]),
                dict(available[2]),
            ],
            "non-str-selector": [
                {"name": "标题", "selector": None},
                dict(available[1]),
                dict(available[2]),
            ],
        }
        for label, fields in field_cases.items():
            with self.subTest(case=label):
                observed = make_observed(spec)
                observed["view"]["fields"] = fields
                self.assertUnconfirmed(spec, observed)

    def test_rejects_rows_container_count_and_row_shape_errors(self):
        spec = make_spec()

        for bad_rows in (None, (), {}, "rows", 1):
            with self.subTest(rowsType=type(bad_rows).__name__):
                observed = make_observed(spec)
                observed["view"]["rows"] = bad_rows
                self.assertUnconfirmed(spec, observed)

        rows_121 = [[f"标题{i}", "价格", ""] for i in range(121)]
        observed_121 = make_observed(spec, rows=rows_121)
        self.assertUnconfirmed(spec, observed_121)

        for bad_row in (
            ("a", "b", "c"),
            "abc",
            {"0": "a", "1": "b", "2": "c"},
            None,
            1,
            [],
            ["a", "b"],
            ["a", "b", "c", "d"],
            ["a", "b", "c", "d", "e"],
        ):
            with self.subTest(rowType=type(bad_row).__name__, row=bad_row):
                observed = make_observed(spec, rows=[bad_row])
                self.assertUnconfirmed(spec, observed)

    def test_rejects_bad_cell_types_unicode_surrogates_nul_and_length(self):
        spec = make_spec()
        bad_cells = [
            ("none", None),
            ("int", 7),
            ("float", 1.0),
            ("true", True),
            ("false", False),
            ("list", ["x"]),
            ("dict", {"x": 1}),
            ("bytes", b"x"),
            ("ascii-351", "a" * 351),
            ("chinese-351", "中" * 351),
            ("emoji-351", "😀" * 351),
            ("nul-only", "\x00"),
            ("nul-embedded", "a\x00b"),
            ("nul-after-350", "a" * 350 + "\x00"),
            ("high-surrogate", "\ud800"),
            ("low-surrogate", "\udfff"),
            ("surrogate-embedded", "a\ud800b"),
            ("escaped-surrogate-pair", "\ud83d\ude00"),
            ("emoji-then-surrogate", "😀\udfff"),
        ]
        for column in range(3):
            for label, bad_value in bad_cells:
                with self.subTest(column=column, case=label):
                    row = ["正常标题", "正常价格", "正常时间"]
                    row[column] = bad_value
                    observed = make_observed(spec, rows=[row])
                    self.assertUnconfirmed(spec, observed)

    def test_any_invalid_row_rejects_the_whole_result(self):
        spec = make_spec()
        bad_rows_cases = [
            [["甲", "¥1", ""], ["乙", "¥2", None]],
            [["甲", "¥1", ""], ["乙", "\ud800", ""]],
            [["甲", True, ""], ["乙", "¥2", ""]],
            [["甲", "¥1", ""], "not-a-row"],
            [["甲", "¥1", ""], ["乙", "¥2", "", "extra"]],
            [["甲", "¥1", ""], ["乙", "¥2", "\x00"]],
        ]
        for index, rows in enumerate(bad_rows_cases):
            with self.subTest(case=index):
                observed = make_observed(spec, rows=rows)
                self.assertUnconfirmed(spec, observed)

        self.assertEqual(
            compose_frame_records(
                spec,
                make_observed(spec, rows=[["甲", "¥1", ""]]),
            ),
            [{"标题": "甲", "发布时间": ""}],
        )

    def test_rejects_plain_container_and_string_subclasses_in_observed(self):
        class DictSubclass(dict):
            pass

        class ListSubclass(list):
            pass

        class StrSubclass(str):
            pass

        spec = make_spec()
        mutators = [
            ("observed", lambda obs: DictSubclass(obs)),
            ("frame", lambda obs: {**obs, "frame": DictSubclass(obs["frame"])}),
            ("view", lambda obs: {**obs, "view": DictSubclass(obs["view"])}),
            (
                "field-entry",
                lambda obs: {
                    **obs,
                    "view": {
                        **obs["view"],
                        "fields": [
                            DictSubclass(obs["view"]["fields"][0]),
                            *obs["view"]["fields"][1:],
                        ],
                    },
                },
            ),
            (
                "rows",
                lambda obs: {
                    **obs,
                    "view": {**obs["view"], "rows": ListSubclass(obs["view"]["rows"])},
                },
            ),
            (
                "row",
                lambda obs: {
                    **obs,
                    "view": {
                        **obs["view"],
                        "rows": [ListSubclass(obs["view"]["rows"][0])],
                    },
                },
            ),
            (
                "cell",
                lambda obs: {
                    **obs,
                    "view": {
                        **obs["view"],
                        "rows": [
                            [StrSubclass(obs["view"]["rows"][0][0]), "x", ""]
                        ],
                    },
                },
            ),
            ("parentPath", lambda obs: {**obs, "parentPath": StrSubclass(obs["parentPath"])}),
        ]
        for label, mutator in mutators:
            with self.subTest(case=label):
                observed = make_observed(spec)
                self.assertUnconfirmed(spec, mutator(observed))


if __name__ == "__main__":
    unittest.main()