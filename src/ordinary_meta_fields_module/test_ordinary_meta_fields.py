import copy
import unittest

from ordinary_meta_fields import compose_meta_values, validate_meta_field

FIELD_ERROR = "invalid-ordinary-meta-field"
COMPOSE_ERROR = "meta-value-unconfirmed"

ORIGIN_MIN = "http://127.0.0.1:49152"
ORIGIN_MAX = "http://127.0.0.1:65535"
PATH = "/pages/detail_01.html"
REFERENCE_UTC = "2024-02-29T12:34:56.007Z"


class DictSubclass(dict):
    pass


class ListSubclass(list):
    pass


class StrSubclass(str):
    pass


def url_field(name="页面网址"):
    return {"name": name, "extract": "page-url", "selector": ""}


def title_field(name="页面标题"):
    return {"name": name, "extract": "page-title", "selector": "title"}


def run_field(name="采集时间"):
    return {"name": name, "extract": "run-time", "selector": ""}


def fixed_field(name="固定值", literal="示例"):
    return {
        "name": name,
        "extract": "fixed",
        "selector": "",
        "literal": literal,
    }


class _StrictErrorAssertions:
    def assertFieldRejected(self, value):
        with self.assertRaises(ValueError) as caught:
            validate_meta_field(value)
        self.assertIs(type(caught.exception), ValueError)
        self.assertEqual(str(caught.exception), FIELD_ERROR)

    def assertComposeRejected(
        self,
        fields,
        *,
        origin=ORIGIN_MIN,
        path=PATH,
        referenceUtc=None,
        titles=None,
    ):
        with self.assertRaises(ValueError) as caught:
            compose_meta_values(fields, origin, path, referenceUtc, titles)
        self.assertIs(type(caught.exception), ValueError)
        self.assertEqual(str(caught.exception), COMPOSE_ERROR)


class ValidateMetaFieldTests(_StrictErrorAssertions, unittest.TestCase):
    def test_accepts_all_four_shapes_and_returns_fresh_canonical_dicts(self):
        cases = (
            (
                {"selector": "", "name": "页面网址", "extract": "page-url"},
                {"name": "页面网址", "extract": "page-url", "selector": ""},
            ),
            (
                {
                    "name": "页面标题",
                    "extract": "page-title",
                    "selector": "title",
                },
                {
                    "name": "页面标题",
                    "extract": "page-title",
                    "selector": "title",
                },
            ),
            (
                {
                    "selector": "",
                    "literal": " 0012 ",
                    "extract": "fixed",
                    "name": "固定值",
                },
                {
                    "name": "固定值",
                    "extract": "fixed",
                    "selector": "",
                    "literal": " 0012 ",
                },
            ),
            (
                {"extract": "run-time", "selector": "", "name": "采集时间"},
                {"name": "采集时间", "extract": "run-time", "selector": ""},
            ),
        )
        for raw, expected in cases:
            with self.subTest(extract=raw["extract"]):
                raw_snapshot = dict(raw)
                result = validate_meta_field(raw)
                self.assertIs(type(result), dict)
                self.assertEqual(result, expected)
                self.assertEqual(list(result), list(expected))
                self.assertIsNot(result, raw)
                self.assertEqual(raw, raw_snapshot)
                result["name"] = "被修改"
                result["extra"] = "x"
                self.assertEqual(raw, raw_snapshot)

    def test_accepts_name_boundaries_and_allowed_characters(self):
        valid_names = [
            "a",
            "Z",
            "0",
            "a" * 48,
            "汉" * 48,
            "\u3400",
            "\u9fff",
            "字段 A_b-1.2",
            "a  b",
            "_abc",
            "abc_",
            "abc-",
            "abc.",
            "12",
        ]
        for name in valid_names:
            with self.subTest(name=name):
                raw = fixed_field(name, "x")
                result = validate_meta_field(raw)
                self.assertEqual(result["name"], name)

    def test_preserves_literal_verbatim(self):
        literals = [
            "",
            " ",
            "  ",
            " 0012 ",
            "0012",
            " 前后空格 ",
            "普通中文，标点！",
            "中文😀🚀",
            "😀" * 256,
            "字" * 256,
            " " + "字" * 254 + " ",
            "{{name}} ${x} =SUM(A1); <b> 'quote' \"double\" \\slash",
        ]
        for index, literal in enumerate(literals):
            with self.subTest(index=index, literal_length=len(literal)):
                raw = fixed_field(f"固定{index}", literal)
                result = validate_meta_field(raw)
                self.assertIsNot(result, raw)
                self.assertEqual(result["literal"], literal)
                self.assertIs(type(result["literal"]), str)
                self.assertEqual(raw["literal"], literal)

    def test_rejects_invalid_name_length_whitespace_and_characters(self):
        bad_names = [
            "",
            "a" * 49,
            "字" * 49,
            " ",
            " a",
            "a ",
            " a ",
            "  a  ",
            " " + "a" * 47,
            "a" * 47 + " ",
            "a\tb",
            "a\nb",
            "a\rb",
            "a\x00b",
            "a\u00a0b",
            "a\u3000b",
            "\u3000a",
            "a\u3000",
            "a/b",
            "a@b",
            "a#b",
            "a$b",
            "a%b",
            "a+b",
            "a=b",
            "a:b",
            "a,b",
            "a!b",
            "字段，值",
            "标题。",
            "a😀b",
            "é",
            "Ａ",
            "\u33ff",
            "\ua000",
            "\U00020000",
        ]
        for name in bad_names:
            with self.subTest(name=name):
                self.assertFieldRejected(fixed_field(name, "x"))

    def test_rejects_sensitive_identifiers_and_variants(self):
        sensitive_names = [
            "password",
            "Password",
            "my_password",
            "passwd",
            "user-passwd",
            "credential",
            "credentials",
            "username",
            "user_name",
            "session",
            "SESSION",
            "token",
            "access-token",
            "secret",
            "client_secret",
            "account",
            "account_id",
            "cookie",
            "authorization",
            "authorisation",
            "api-key",
            "api_key",
            "API KEY",
            "apikey",
            "private-key",
            "private_key",
            "Private Key",
            "privatekey",
            "密码",
            "用户密码",
            "账号",
            "账号名称",
            "帐号",
            "银行帐号",
            "账户",
            "用户账户",
            "密钥",
            "应用密钥",
            "凭据",
            "访问凭据",
            "口令",
            "支付口令",
            "验证码",
            "短信验证码",
            "pwd",
            "passcode",
            "passphrase",
            "access-key",
            "secret_key",
            "bearer",
            "jwt",
            "csrf",
            "会话",
            "令牌",
            "私钥",
        ]
        for name in sensitive_names:
            with self.subTest(name=name):
                self.assertFieldRejected(fixed_field(name, "x"))

    def test_rejects_prototype_pollution_names(self):
        for name in (
            "__proto__",
            "__PROTO__",
            "constructor",
            "Constructor",
            "prototype",
            "Prototype",
            "constructor.prototype",
            "my_prototype",
            "prototype_name",
        ):
            with self.subTest(name=name):
                self.assertFieldRejected(fixed_field(name, "x"))

    def test_rejects_wrong_shapes_unknown_keys_scope_and_defaults(self):
        bad_inputs = [
            None,
            [],
            (),
            "x",
            1,
            True,
            b"x",
            DictSubclass(url_field()),
            {},
            {"name": "固定值"},
            {"extract": "page-url", "selector": ""},
            {"name": "页面网址", "selector": ""},
            {"name": "页面网址", "extract": "page-url"},
            {"name": "固定值", "extract": "fixed", "selector": ""},
            {
                "name": "页面网址",
                "extract": "page-url",
                "selector": "",
                "literal": "",
            },
            {
                "name": "页面标题",
                "extract": "page-title",
                "selector": "title",
                "literal": "x",
            },
            {
                "name": "采集时间",
                "extract": "run-time",
                "selector": "",
                "literal": "",
            },
            {
                "name": "页面网址",
                "extract": "page-url",
                "selector": "",
                "scope": "page",
            },
            {
                "name": "页面网址",
                "extract": "page-url",
                "selector": "",
                "default": "x",
            },
            {
                "name": "固定值",
                "extract": "fixed",
                "selector": "",
                "literal": "x",
                "scope": "page",
            },
            {
                "name": "固定值",
                "extract": "fixed",
                "selector": "",
                "literal": "x",
                "extra": 1,
            },
            {
                "name": "页面网址",
                "extract": "page-url",
                "selector": "",
                "__proto__": "x",
            },
            {
                StrSubclass("name"): "固定值",
                "extract": "fixed",
                "selector": "",
                "literal": "x",
            },
            {
                "name": "固定值",
                "extract": "fixed",
                "selector": "",
                "literal": "x",
                1: "x",
            },
        ]
        for value in bad_inputs:
            with self.subTest(value=repr(value)):
                self.assertFieldRejected(value)

    def test_rejects_bad_extract_and_non_string_components(self):
        base_url = {"name": "页面网址", "extract": "page-url", "selector": ""}
        for extract in (
            None,
            True,
            False,
            0,
            1,
            [],
            {},
            b"page-url",
            StrSubclass("page-url"),
            "PAGE-URL",
            "page_url",
            "page url",
            " page-url",
            "page-url ",
            "",
            "text",
            "fixed ",
            "FIXED",
            "run_time",
            "run-time ",
        ):
            with self.subTest(extract=repr(extract)):
                raw = dict(base_url)
                raw["extract"] = extract
                self.assertFieldRejected(raw)

        for name in (None, True, 1, [], {}, b"a", StrSubclass("合法")):
            with self.subTest(name_type=type(name).__name__):
                raw = dict(base_url)
                raw["name"] = name
                self.assertFieldRejected(raw)

        for selector in (
            None,
            True,
            1,
            [],
            {},
            b"",
            StrSubclass(""),
            StrSubclass("title"),
        ):
            with self.subTest(selector_type=type(selector).__name__):
                raw = dict(base_url)
                raw["selector"] = selector
                self.assertFieldRejected(raw)

        for selector in (None, True, 1, [], {}, b"title", StrSubclass("title")):
            with self.subTest(title_selector_type=type(selector).__name__):
                raw = {
                    "name": "页面标题",
                    "extract": "page-title",
                    "selector": selector,
                }
                self.assertFieldRejected(raw)

    def test_rejects_wrong_selectors_without_defaults_or_trimming(self):
        title_bad_selectors = [
            "",
            "h1",
            "TITLE",
            "Title",
            " title",
            "title ",
            "title\n",
            None,
            1,
            True,
        ]
        for selector in title_bad_selectors:
            with self.subTest(extract="page-title", selector=repr(selector)):
                self.assertFieldRejected(
                    {
                        "name": "页面标题",
                        "extract": "page-title",
                        "selector": selector,
                    }
                )

        other_bad_selectors = [
            "title",
            " title",
            "title ",
            "TITLE",
            " ",
            ".title",
            None,
            0,
            False,
        ]
        for extract in ("page-url", "run-time", "fixed"):
            for selector in other_bad_selectors:
                with self.subTest(extract=extract, selector=repr(selector)):
                    raw = {
                        "name": "字段",
                        "extract": extract,
                        "selector": selector,
                    }
                    if extract == "fixed":
                        raw["literal"] = ""
                    self.assertFieldRejected(raw)

    def test_rejects_bad_literals_length_type_controls_and_surrogates(self):
        for literal in (
            None,
            True,
            False,
            0,
            12,
            1.5,
            [],
            {},
            b"",
            StrSubclass("x"),
        ):
            with self.subTest(literal_type=type(literal).__name__):
                self.assertFieldRejected(fixed_field("固定值", literal))

        for literal in (
            "a" * 257,
            "字" * 257,
            "😀" * 257,
            "a" * 256 + " ",
        ):
            with self.subTest(length=len(literal)):
                self.assertFieldRejected(fixed_field("固定值", literal))

        for literal in (
            "\x00",
            "a\x00b",
            "\t",
            "a\tb",
            "\n",
            "\r",
            "\x1f",
            "\x7f",
            "\x80",
            "\x85",
            "\x9f",
            "\ud800",
            "\udfff",
            "a\udbffb",
            chr(0xD83D) + chr(0xDE00),
        ):
            with self.subTest(literal=repr(literal)):
                self.assertFieldRejected(fixed_field("固定值", literal))


class ComposeMetaValuesTests(_StrictErrorAssertions, unittest.TestCase):
    def test_composes_all_four_types_in_input_order(self):
        fields = [
            fixed_field("固定字面值", " 0012 "),
            url_field("页面网址"),
            run_field("采集时间"),
            title_field("页面标题"),
        ]
        titles = ["  公开   页面   标题  "]
        snapshot = copy.deepcopy(fields)

        result = compose_meta_values(
            fields, ORIGIN_MIN, PATH, REFERENCE_UTC, titles
        )

        self.assertIs(type(result), dict)
        self.assertEqual(
            result,
            {
                "固定字面值": " 0012 ",
                "页面网址": ORIGIN_MIN + PATH,
                "采集时间": REFERENCE_UTC,
                "页面标题": "公开 页面 标题",
            },
        )
        self.assertEqual(
            list(result),
            ["固定字面值", "页面网址", "采集时间", "页面标题"],
        )
        for key, value in result.items():
            self.assertIs(type(key), str)
            self.assertIs(type(value), str)
        self.assertEqual(fields, snapshot)
        self.assertEqual(titles, ["  公开   页面   标题  "])

    def test_composes_multiple_fields_of_each_kind_and_multiple_fixed_values(self):
        origin = ORIGIN_MAX
        path = "/Docs/A_b-c/Page_01.html"
        reference = "2026-12-24T08:30:45.123Z"
        fields = [
            url_field("网址一"),
            title_field("页面标题"),
            fixed_field("固定A", ""),
            fixed_field("固定B", " 0012 "),
            run_field("启动时间"),
            fixed_field("固定C", "中文 😀，普通标点！{}"),
            title_field("备用标题"),
            url_field("网址二"),
            run_field("采集时间"),
            fixed_field("固定D", "0012"),
        ]
        snapshot = copy.deepcopy(fields)

        result = compose_meta_values(
            fields, origin, path, reference, ["  A   B  "]
        )

        expected = {
            "网址一": origin + path,
            "页面标题": "A B",
            "固定A": "",
            "固定B": " 0012 ",
            "启动时间": reference,
            "固定C": "中文 😀，普通标点！{}",
            "备用标题": "A B",
            "网址二": origin + path,
            "采集时间": reference,
            "固定D": "0012",
        }
        self.assertEqual(result, expected)
        self.assertEqual(list(result), [field["name"] for field in fields])
        self.assertEqual(fields, snapshot)

    def test_preserves_fixed_literals_without_rewriting(self):
        literals = [
            "",
            " ",
            "  ",
            " 0012 ",
            "0012",
            "  前后空格  ",
            "中文，标点！",
            "😀🚀",
            "😀" * 256,
            "{{name}} ${x} =SUM(A1); <b>",
            " " + "字" * 254 + " ",
        ]
        fields = [
            fixed_field(f"固定{index}", literal)
            for index, literal in enumerate(literals)
        ]
        snapshot = copy.deepcopy(fields)

        result = compose_meta_values(fields, ORIGIN_MIN, PATH, None, None)

        self.assertEqual(
            result,
            {f"固定{index}": literal for index, literal in enumerate(literals)},
        )
        self.assertEqual(fields, snapshot)

    def test_page_url_is_exact_concatenation_at_origin_and_path_boundaries(self):
        cases = (
            (ORIGIN_MIN, "/a.html"),
            (ORIGIN_MAX, "/Docs/A_b-c/Page_01.html"),
            ("http://127.0.0.1:54321", "/" + "a" * 154 + ".html"),
        )
        for origin, path in cases:
            with self.subTest(origin=origin, path_length=len(path)):
                self.assertLessEqual(len(path), 160)
                result = compose_meta_values(
                    [url_field()], origin, path, None, None
                )
                self.assertEqual(result, {"页面网址": origin + path})

    def test_title_whitespace_collapsing_empty_and_max_length(self):
        cases = (
            ("", ""),
            ("     ", ""),
            ("\u3000\u3000", ""),
            ("  公开   页面  标题  ", "公开 页面 标题"),
            ("A\u00a0\u00a0B", "A B"),
            ("\u3000全角\u3000空白\u3000", "全角 空白"),
            ("普通，标点！ 😀", "普通，标点！ 😀"),
            ("a" * 350, "a" * 350),
            ("😀" * 350, "😀" * 350),
        )
        for raw_title, expected in cases:
            with self.subTest(raw_length=len(raw_title)):
                titles = [raw_title]
                result = compose_meta_values(
                    [title_field()], ORIGIN_MIN, PATH, None, titles
                )
                self.assertEqual(result, {"页面标题": expected})
                self.assertEqual(titles, [raw_title])

    def test_run_time_is_fixed_repeated_and_accepts_valid_leap_days(self):
        valid_references = (
            "2024-02-29T12:34:56.007Z",
            "2000-02-29T00:00:00.000Z",
            "2026-12-24T08:30:45.123Z",
            "1999-12-31T23:59:59.999Z",
            "0001-01-01T00:00:00.000Z",
            "9999-12-31T23:59:59.999Z",
        )
        for reference in valid_references:
            with self.subTest(reference=reference):
                fields = [run_field("启动时间"), run_field("采集时间")]
                snapshot = copy.deepcopy(fields)

                first = compose_meta_values(
                    fields, ORIGIN_MIN, PATH, reference, None
                )
                second = compose_meta_values(
                    fields, ORIGIN_MIN, PATH, reference, None
                )

                expected = {"启动时间": reference, "采集时间": reference}
                self.assertEqual(first, expected)
                self.assertEqual(second, expected)
                self.assertIsNot(first, second)
                self.assertEqual(first["启动时间"], first["采集时间"])
                self.assertEqual(fields, snapshot)

    def test_outputs_only_selected_fields_and_allows_optional_unused_values(self):
        fixed = fixed_field("备注", "值")
        self.assertEqual(
            compose_meta_values([fixed], ORIGIN_MIN, PATH, None, None),
            {"备注": "值"},
        )
        self.assertEqual(
            compose_meta_values(
                [fixed], ORIGIN_MIN, PATH, REFERENCE_UTC, None
            ),
            {"备注": "值"},
        )
        self.assertEqual(
            compose_meta_values([url_field()], ORIGIN_MIN, PATH, None, None),
            {"页面网址": ORIGIN_MIN + PATH},
        )
        self.assertEqual(
            compose_meta_values(
                [title_field()], ORIGIN_MIN, PATH, None, [" 标题 "]
            ),
            {"页面标题": "标题"},
        )
        self.assertEqual(
            compose_meta_values(
                [run_field()], ORIGIN_MIN, PATH, REFERENCE_UTC, None
            ),
            {"采集时间": REFERENCE_UTC},
        )

    def test_twelve_fields_keep_input_order_identity_and_inputs_unchanged(self):
        fields = [fixed_field(f"字段{index}", str(index)) for index in range(12)]
        snapshot = copy.deepcopy(fields)

        result = compose_meta_values(fields, ORIGIN_MIN, PATH, None, None)

        self.assertEqual(
            list(result), [f"字段{index}" for index in range(12)]
        )
        self.assertEqual(
            list(result.values()), [str(index) for index in range(12)]
        )
        self.assertEqual(fields, snapshot)

    def test_repeated_calls_do_not_alias_or_mutate_inputs(self):
        fields = [
            fixed_field("固定", " x "),
            url_field(),
            title_field(),
            run_field(),
        ]
        snapshot = copy.deepcopy(fields)
        titles = ["  A   B  "]
        titles_snapshot = list(titles)

        first = compose_meta_values(
            fields, ORIGIN_MIN, PATH, REFERENCE_UTC, titles
        )
        second = compose_meta_values(
            fields, ORIGIN_MIN, PATH, REFERENCE_UTC, titles
        )

        expected = {
            "固定": " x ",
            "页面网址": ORIGIN_MIN + PATH,
            "页面标题": "A B",
            "采集时间": REFERENCE_UTC,
        }
        self.assertEqual(first, expected)
        self.assertEqual(second, expected)
        self.assertIsNot(first, second)
        self.assertEqual(fields, snapshot)
        self.assertEqual(titles, titles_snapshot)

        first["固定"] = "被修改"
        first["额外"] = "x"
        self.assertEqual(fields, snapshot)
        self.assertEqual(
            compose_meta_values(
                fields, ORIGIN_MIN, PATH, REFERENCE_UTC, titles
            ),
            expected,
        )

    def test_rejects_invalid_origins(self):
        bad_origins = [
            None,
            True,
            False,
            49152,
            [],
            {},
            b"http://127.0.0.1:49152",
            StrSubclass(ORIGIN_MIN),
            "http://127.0.0.1:49151",
            "http://127.0.0.1:65536",
            "http://127.0.0.1:99999",
            "http://127.0.0.1:00080",
            "http://127.0.0.1:4915",
            "http://127.0.0.1:049152",
            "http://127.0.0.1:491520",
            "http://127.0.0.1:00000",
            "http://127.0.0.1:",
            "http://127.0.0.1",
            "http://127.0.0.1:49152/",
            "http://127.0.0.1:49152/a.html",
            "http://127.0.0.1:49152?x=1",
            "http://127.0.0.1:49152#frag",
            "http://127.0.0.1:49152#",
            "http://user@127.0.0.1:49152",
            "http://user:pass@127.0.0.1:49152",
            "http://user%40x@127.0.0.1:49152",
            "https://127.0.0.1:49152",
            "ftp://127.0.0.1:49152",
            "HTTP://127.0.0.1:49152",
            "http://localhost:49152",
            "http://127.0.0.2:49152",
            "http://127.000.000.001:49152",
            "http://[::1]:49152",
            "http://127.0.0.1:49152 ",
            " http://127.0.0.1:49152",
            "http://127.0.0.1:49152\n",
            "http://127.0.0.1:４９１５２",
            "http://127.0.0.1:49152.",
            "http://127.0.0.1:49152:49152",
            "http://127.0.0.1:49152/../",
        ]
        for origin in bad_origins:
            with self.subTest(origin=repr(origin)):
                self.assertComposeRejected(
                    [fixed_field()],
                    origin=origin,
                    path=PATH,
                    referenceUtc=None,
                    titles=None,
                )

    def test_rejects_invalid_paths(self):
        bad_paths = [
            None,
            True,
            0,
            [],
            {},
            b"/a.html",
            StrSubclass("/a.html"),
            "",
            "/",
            "a.html",
            "/.html",
            "/a.htm",
            "/a.HTML",
            "/a.html/",
            "/a.html?x=1",
            "/a.html#frag",
            "/a//b.html",
            "/a/../b.html",
            "/./a.html",
            "/a.b.html",
            "/a b.html",
            "/a%20b.html",
            "/中文.html",
            "/a\\b.html",
            "/a.html\n",
            "/a.html ",
            " /a.html",
            "//a.html",
            "/a/b",
            "/a/b/",
            "/a/b.html/",
            "/" + "a" * 155 + ".html",
            "/ok/" + "a" * 153 + ".html",
        ]
        for path in bad_paths:
            with self.subTest(path=repr(path)):
                self.assertComposeRejected(
                    [fixed_field()],
                    origin=ORIGIN_MIN,
                    path=path,
                    referenceUtc=None,
                    titles=None,
                )

    def test_rejects_sensitive_and_prototype_words_in_paths(self):
        bad_paths = [
            "/password.html",
            "/PASSWORD.html",
            "/user_password.html",
            "/passwd.html",
            "/credential.html",
            "/username.html",
            "/session.html",
            "/token.html",
            "/my-token-01.html",
            "/secret/data.html",
            "/account.html",
            "/cookie.html",
            "/authorization.html",
            "/authorisation.html",
            "/api-key.html",
            "/api_key.html",
            "/API-KEY.html",
            "/apikey.html",
            "/private-key.html",
            "/private_key.html",
            "/privatekey.html",
            "/a/b/secret.html",
            "/a/account/page.html",
            "/pa/ssword.html",
            "/prototype.html",
            "/__proto__.html",
            "/constructor/page.html",
        ]
        for path in bad_paths:
            with self.subTest(path=path):
                self.assertComposeRejected(
                    [fixed_field()],
                    origin=ORIGIN_MIN,
                    path=path,
                    referenceUtc=None,
                    titles=None,
                )

    def test_rejects_invalid_titles_when_page_title_is_selected(self):
        bad_titles = [
            None,
            (),
            ("ok",),
            "ok",
            {"ok": 1},
            ListSubclass(["ok"]),
            [],
            ["a", "b"],
            ["a", "b", "c"],
            [1],
            [None],
            [True],
            [b"x"],
            [[]],
            [StrSubclass("ok")],
            ["a" * 351],
            ["😀" * 351],
            ["\x00"],
            ["a\x00b"],
            ["\t"],
            ["\n"],
            ["\r"],
            ["\x7f"],
            ["\x80"],
            ["\x85"],
            ["\x9f"],
            ["\ud800"],
            ["a\udfffb"],
            [chr(0xD83D) + chr(0xDE00)],
        ]
        fields = [title_field()]
        snapshot = copy.deepcopy(fields)
        for titles in bad_titles:
            with self.subTest(titles=repr(titles)):
                self.assertComposeRejected(
                    fields,
                    origin=ORIGIN_MIN,
                    path=PATH,
                    referenceUtc=None,
                    titles=titles,
                )
                self.assertEqual(fields, snapshot)

    def test_requires_titles_to_be_none_without_page_title_field(self):
        fields = [fixed_field()]
        for titles in ([], ["标题"], "", ("标题",), {}, False, 0, [""]):
            with self.subTest(titles=repr(titles)):
                self.assertComposeRejected(
                    fields,
                    origin=ORIGIN_MIN,
                    path=PATH,
                    referenceUtc=None,
                    titles=titles,
                )

    def test_rejects_invalid_reference_utc_when_run_time_is_selected(self):
        bad_references = [
            None,
            True,
            False,
            0,
            123,
            [],
            {},
            b"2026-12-24T08:30:45.123Z",
            StrSubclass(REFERENCE_UTC),
            "2026-12-24T08:30:45Z",
            "2026-12-24T08:30:45.12Z",
            "2026-12-24T08:30:45.1234Z",
            "2026-12-24T08:30:45.123+00:00",
            "2026-12-24T08:30:45.123+0000",
            "2026-12-24T08:30:45.123z",
            "2026-12-24t08:30:45.123Z",
            "2026-12-24 08:30:45.123Z",
            "2026-12-24T08:30:45,123Z",
            " 2026-12-24T08:30:45.123Z",
            "2026-12-24T08:30:45.123Z ",
            "2026-12-24T08:30:45.123Z\n",
            "2026-12-24T08:30:45.123ZZ",
            "2026-12-24T08:30:45.123",
            "26-12-24T08:30:45.123Z",
            "10000-12-24T08:30:45.123Z",
            "0000-01-01T00:00:00.000Z",
            "2026-02-29T00:00:00.000Z",
            "1900-02-29T00:00:00.000Z",
            "2100-02-29T00:00:00.000Z",
            "2024-04-31T00:00:00.000Z",
            "2024-00-10T00:00:00.000Z",
            "2024-13-10T00:00:00.000Z",
            "2024-01-00T00:00:00.000Z",
            "2024-01-32T00:00:00.000Z",
            "2024-01-01T24:00:00.000Z",
            "2024-01-01T23:60:00.000Z",
            "2024-01-01T23:59:60.000Z",
            "2024-01-01T23:59:59.1000Z",
            "２０２６-12-24T08:30:45.123Z",
            "2026-12-24T08:30:45.123+08:00",
        ]
        fields = [run_field()]
        snapshot = copy.deepcopy(fields)
        for reference in bad_references:
            with self.subTest(reference=repr(reference)):
                self.assertComposeRejected(
                    fields,
                    origin=ORIGIN_MIN,
                    path=PATH,
                    referenceUtc=reference,
                    titles=None,
                )
                self.assertEqual(fields, snapshot)

    def test_reference_utc_may_be_none_or_valid_without_run_time_field(self):
        fields = [fixed_field()]
        self.assertEqual(
            compose_meta_values(fields, ORIGIN_MIN, PATH, None, None),
            {"固定值": "示例"},
        )
        self.assertEqual(
            compose_meta_values(
                fields, ORIGIN_MIN, PATH, REFERENCE_UTC, None
            ),
            {"固定值": "示例"},
        )
        for reference in (
            "",
            "not-a-date",
            "2026-02-29T00:00:00.000Z",
            0,
            True,
            StrSubclass(REFERENCE_UTC),
        ):
            with self.subTest(reference=repr(reference)):
                self.assertComposeRejected(
                    fields,
                    origin=ORIGIN_MIN,
                    path=PATH,
                    referenceUtc=reference,
                    titles=None,
                )

    def test_rejects_non_list_or_out_of_range_fields(self):
        for fields in (
            None,
            True,
            0,
            {},
            (),
            [],
            set(),
            "x",
            ListSubclass([fixed_field()]),
            (fixed_field(),),
            {"a": 1},
        ):
            with self.subTest(fields=repr(fields)):
                self.assertComposeRejected(
                    fields,
                    origin=ORIGIN_MIN,
                    path=PATH,
                    referenceUtc=None,
                    titles=None,
                )

        thirteen = [
            fixed_field(f"字段{index}", str(index)) for index in range(13)
        ]
        snapshot = copy.deepcopy(thirteen)
        self.assertComposeRejected(
            thirteen,
            origin=ORIGIN_MIN,
            path=PATH,
            referenceUtc=None,
            titles=None,
        )
        self.assertEqual(thirteen, snapshot)

    def test_rejects_invalid_field_elements_with_overall_error(self):
        bad_lists = [
            [fixed_field("甲", "1"), None],
            [
                fixed_field("甲", "1"),
                {
                    "name": "乙",
                    "extract": "fixed",
                    "selector": "",
                    "literal": "2",
                    "scope": "x",
                },
            ],
            [
                fixed_field("甲", "1"),
                {
                    "name": "密码",
                    "extract": "fixed",
                    "selector": "",
                    "literal": "x",
                },
            ],
            [
                fixed_field("甲", "1"),
                {
                    "name": "页面网址",
                    "extract": "page-url",
                    "selector": "",
                    "literal": "",
                },
            ],
            [fixed_field("甲", "1"), DictSubclass(fixed_field("乙", "2"))],
        ]
        for fields in bad_lists:
            with self.subTest(fields=repr(fields)):
                snapshot = copy.deepcopy(fields)
                self.assertComposeRejected(
                    fields,
                    origin=ORIGIN_MIN,
                    path=PATH,
                    referenceUtc=None,
                    titles=None,
                )
                self.assertEqual(fields, snapshot)

    def test_rejects_duplicate_field_names(self):
        shared = fixed_field("重复", "1")
        duplicate_lists = [
            [fixed_field("重复", "1"), fixed_field("重复", "2")],
            [fixed_field("重复", "1"), url_field("重复")],
            [shared, shared],
            [
                fixed_field("甲", "1"),
                fixed_field("乙", "2"),
                fixed_field("乙", "3"),
            ],
        ]
        for fields in duplicate_lists:
            with self.subTest(names=[field["name"] for field in fields]):
                snapshot = copy.deepcopy(fields)
                self.assertComposeRejected(
                    fields,
                    origin=ORIGIN_MIN,
                    path=PATH,
                    referenceUtc=None,
                    titles=None,
                )
                self.assertEqual(fields, snapshot)

    def test_invalid_composition_does_not_mutate_inputs(self):
        fields = [fixed_field("固定", " x "), title_field("标题")]
        snapshot = copy.deepcopy(fields)
        titles = [" 标题 "]
        titles_snapshot = list(titles)

        self.assertComposeRejected(
            fields,
            origin="http://127.0.0.1:49151",
            path=PATH,
            referenceUtc=REFERENCE_UTC,
            titles=titles,
        )
        self.assertEqual(fields, snapshot)
        self.assertEqual(titles, titles_snapshot)

        self.assertComposeRejected(
            fields,
            origin=ORIGIN_MIN,
            path="/password.html",
            referenceUtc=REFERENCE_UTC,
            titles=titles,
        )
        self.assertEqual(fields, snapshot)
        self.assertEqual(titles, titles_snapshot)

        self.assertComposeRejected(
            fields,
            origin=ORIGIN_MIN,
            path=PATH,
            referenceUtc="2026-02-29T00:00:00.000Z",
            titles=titles,
        )
        self.assertEqual(fields, snapshot)
        self.assertEqual(titles, titles_snapshot)


if __name__ == "__main__":
    unittest.main()