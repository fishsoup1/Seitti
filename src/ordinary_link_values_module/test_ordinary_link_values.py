import copy
import unittest

from ordinary_link_values import checked_link_values, link_plan

SOURCE = "/lists/index.html"
TARGET_A = "/lists/alpha-01.html"
TARGET_B = "/lists/beta_02.html"
TARGET_C = "/lists/gamma.html"
LIST_SELECTOR = "div.row"
ANCHOR_SELECTOR = "a.item"
DETAIL_NAME = "商品 详情_01.-A"
_UNSET = object()


def make_grant(targets=(TARGET_A, TARGET_B), extra_paths=()):
    paths = []
    for path in (SOURCE, *targets, TARGET_A, TARGET_B, TARGET_C, *extra_paths):
        if path not in paths:
            paths.append(path)
    return {
        "paths": paths,
        "publicViews": {
            SOURCE: {
                "list": LIST_SELECTOR,
                "detailLink": {"name": DETAIL_NAME, "selector": ANCHOR_SELECTOR},
            }
        },
        "publicDetailLinks": {SOURCE: list(targets)},
    }


def make_plan(
    targets=(TARGET_A, TARGET_B, TARGET_C),
    list_selector=LIST_SELECTOR,
    anchor_selector=ANCHOR_SELECTOR,
):
    grant = make_grant(targets=targets)
    grant["publicViews"][SOURCE]["list"] = list_selector
    grant["publicViews"][SOURCE]["detailLink"]["selector"] = anchor_selector
    return link_plan(grant, SOURCE, list_selector, anchor_selector)


def wrap_html(body, head="", doctype="<!doctype html>"):
    return (
        doctype
        + "<html><head><title>synthetic</title>"
        + head
        + "</head><body>"
        + body
        + "</body></html>"
    ).encode("utf-8")


def one_row(href, anchor_class="item", anchor_attrs="", inner=None):
    content = inner if inner is not None else "Item"
    return (
        '<div class="row">'
        f'<a class="{anchor_class}" href="{href}"{anchor_attrs}>{content}</a>'
        "</div>"
    )


class LinkPlanTests(unittest.TestCase):
    def assertPlanRejected(
        self,
        grant,
        source=SOURCE,
        list_selector=LIST_SELECTOR,
        anchor_selector=ANCHOR_SELECTOR,
    ):
        with self.assertRaises(ValueError) as caught:
            link_plan(grant, source, list_selector, anchor_selector)
        self.assertEqual(str(caught.exception), "link-not-granted")

    def test_valid_plan_two_targets_exact_shape_and_alias_free(self):
        grant = make_grant(targets=(TARGET_A, TARGET_B))
        raw_targets = grant["publicDetailLinks"][SOURCE]
        plan = link_plan(grant, SOURCE, LIST_SELECTOR, ANCHOR_SELECTOR)

        self.assertEqual(
            plan,
            {
                "source": SOURCE,
                "list": LIST_SELECTOR,
                "selector": ANCHOR_SELECTOR,
                "targets": [TARGET_A, TARGET_B],
            },
        )
        self.assertEqual(list(plan.keys()), ["source", "list", "selector", "targets"])
        self.assertIsInstance(plan["targets"], list)
        self.assertIsNot(plan["targets"], raw_targets)

    def test_valid_plan_three_targets_and_unrelated_json_data_ignored(self):
        extra_paths = (
            "/config/settings.json",
            "/assets/logo.png",
            "/docs/prototype.html",
            "/api/items?format=json",
            "/other/feed.html",
            "/other/entry.html",
        )
        grant = make_grant(targets=(TARGET_A, TARGET_B, TARGET_C), extra_paths=extra_paths)
        grant["version"] = 3
        grant["metadata"] = {"owners": ["x"], "enabled": True, "empty": None}
        grant["publicViews"][SOURCE]["note"] = {"anything": [1, False, None]}
        grant["publicViews"][SOURCE]["next"] = {
            "name": "下一页",
            "selector": "a.next-page",
        }
        grant["publicDetailLinks"]["/other/feed.html"] = ["/other/entry.html"]

        plan = link_plan(grant, SOURCE, LIST_SELECTOR, ANCHOR_SELECTOR)

        self.assertEqual(plan["targets"], [TARGET_A, TARGET_B, TARGET_C])

    def test_valid_plan_64_targets_and_160_char_target_boundary(self):
        targets = [f"/lists/item-{index:02d}.html" for index in range(64)]
        plan = link_plan(make_grant(targets=targets), SOURCE, LIST_SELECTOR, ANCHOR_SELECTOR)
        self.assertEqual(len(plan["targets"]), 64)

        long_ok = "/" + "a" * 154 + ".html"
        self.assertEqual(len(long_ok), 160)
        grant = make_grant(targets=(long_ok,))
        self.assertEqual(
            link_plan(grant, SOURCE, LIST_SELECTOR, ANCHOR_SELECTOR)["targets"],
            [long_ok],
        )

        too_many = targets + ["/lists/item-64.html"]
        self.assertPlanRejected(make_grant(targets=too_many))

    def test_valid_plan_accepts_next_none_and_non_sensitive_lookalikes(self):
        grant = make_grant(
            targets=("/lists/authors.html", "/lists/monkey.html", "/lists/public.html")
        )
        grant["publicViews"][SOURCE]["detailLink"]["name"] = "作者 列表"
        grant["publicViews"][SOURCE]["detailLink"]["selector"] = "a.author"
        grant["publicViews"][SOURCE]["next"] = None
        plan = link_plan(grant, SOURCE, LIST_SELECTOR, "a.author")
        self.assertEqual(
            plan["targets"],
            ["/lists/authors.html", "/lists/monkey.html", "/lists/public.html"],
        )

    def test_detail_name_rules_length_chars_prototype_and_sensitive(self):
        valid_names = ("商品 详情_01.-A", "A" * 40, "商" * 40)
        for name in valid_names:
            with self.subTest(valid=name):
                grant = make_grant()
                grant["publicViews"][SOURCE]["detailLink"]["name"] = name
                plan = link_plan(grant, SOURCE, LIST_SELECTOR, ANCHOR_SELECTOR)
                self.assertEqual(plan["source"], SOURCE)

        invalid_names = (
            "",
            "   ",
            "A" * 41,
            "商" * 41,
            "bad/name",
            "bad!name",
            "bad\nname",
            "emoji😀",
            "用户密码",
            "账号详情",
            "口令列表",
            "验证码",
            "用户 token",
            "api-key",
            "Password",
            "constructor",
            "__proto__",
            "Prototype",
            "toString",
            "valueOf",
            "hasOwnProperty",
        )
        for name in invalid_names:
            with self.subTest(invalid=name):
                grant = make_grant()
                grant["publicViews"][SOURCE]["detailLink"]["name"] = name
                self.assertPlanRejected(grant)

    def test_detail_name_rejects_leading_or_trailing_whitespace(self):
        names = (
            " 商品 详情_01.-A",
            "商品 详情_01.-A ",
            "\t商品 详情_01.-A",
            "商品 详情_01.-A\n",
            "\u3000商品 详情_01.-A",
            "商品 详情_01.-A\u3000",
            " " + "A" * 39,
            "A" * 39 + " ",
        )
        for name in names:
            with self.subTest(name=name):
                grant = make_grant()
                grant["publicViews"][SOURCE]["detailLink"]["name"] = name
                self.assertPlanRejected(grant)

    def test_rejects_bad_grant_and_paths_list_shapes(self):
        for bad_grant in (None, [], "grant", 1, True, ()):
            with self.subTest(grant=bad_grant):
                self.assertPlanRejected(bad_grant)

        for bad_paths in (None, "paths", (), {}, 1):
            with self.subTest(paths=bad_paths):
                grant = make_grant()
                grant["paths"] = bad_paths
                self.assertPlanRejected(grant)

        for bad_entry in (None, 1, True, ["/lists/alpha-01.html"], {"path": "x"}):
            with self.subTest(entry=bad_entry):
                grant = make_grant()
                grant["paths"].append(bad_entry)
                self.assertPlanRejected(grant)

        grant = make_grant()
        grant["paths"].append("")
        self.assertPlanRejected(grant)

        grant = make_grant(extra_paths=("/config/settings.json",))
        grant["paths"].append("/config/settings.json")
        self.assertPlanRejected(grant)

        grant = make_grant()
        grant["paths"].remove(SOURCE)
        self.assertPlanRejected(grant)

    def test_rejects_invalid_path_syntax_external_encoded_query_and_length(self):
        bad_paths = (
            "lists/alpha.html",
            "https://example.com/lists/alpha.html",
            "//example.com/lists/alpha.html",
            "/lists/../alpha.html",
            "/lists/./alpha.html",
            "/lists//alpha.html",
            "/lists/alpha.html?x=1",
            "/lists/alpha.html#frag",
            "/lists/%61.html",
            "/lists/alpha.HTML",
            "/lists/alpha.htm",
            "/lists/.html",
            "/lists/alpha.html/",
            "/lists\\alpha.html",
            "/lists/alpha.html\n",
            "/" + "a" * 155 + ".html",
        )
        for bad in bad_paths:
            with self.subTest(target=bad):
                self.assertPlanRejected(make_grant(targets=(bad,)))
            with self.subTest(source=bad):
                self.assertPlanRejected(make_grant(), source=bad)

        self.assertPlanRejected(make_grant(targets=(SOURCE,)))

    def test_rejects_sensitive_paths_selectors_and_names(self):
        sensitive_targets = (
            "/lists/password.html",
            "/lists/passwd.html",
            "/lists/username.html",
            "/lists/session.html",
            "/lists/token.html",
            "/lists/secret.html",
            "/lists/account.html",
            "/lists/cookie.html",
            "/lists/authorization.html",
            "/lists/authorisation.html",
            "/lists/api-key.html",
            "/lists/private-key.html",
            "/lists/user-token-list.html",
        )
        for path in sensitive_targets:
            with self.subTest(target=path):
                self.assertPlanRejected(make_grant(targets=(path,)))

        for selector in (
            "div.password",
            "div.token-list",
            "div.session-list",
            "div.user_account",
            "a.secret",
            "a.api-key",
            "a.account",
            "a.session",
        ):
            with self.subTest(selector=selector):
                self.assertPlanRejected(
                    make_grant(),
                    list_selector=selector if selector.startswith("div.") else LIST_SELECTOR,
                    anchor_selector=selector if selector.startswith("a.") else ANCHOR_SELECTOR,
                )

        for bad_list in (
            "ul.row",
            "div.row extra",
            "div.1row",
            "div." + "a" * 34,
            "div.row\n",
            "DIV.row",
            "article.row.sub",
            "div.item",
            None,
            1,
        ):
            with self.subTest(bad_list=bad_list):
                self.assertPlanRejected(
                    make_grant(),
                    list_selector=bad_list,
                    anchor_selector=ANCHOR_SELECTOR,
                )

        for bad_anchor in (
            "a.item.extra",
            "a.1item",
            "a." + "a" * 34,
            "a.item ",
            "A.item",
            "div.item",
            None,
            1,
        ):
            with self.subTest(bad_anchor=bad_anchor):
                self.assertPlanRejected(
                    make_grant(),
                    list_selector=LIST_SELECTOR,
                    anchor_selector=bad_anchor,
                )

    def test_rejects_forged_authorization_and_bad_nested_shapes(self):
        cases = []
        grant = make_grant()
        grant["publicViews"][SOURCE]["list"] = "div.other"
        cases.append(grant)

        grant = make_grant()
        del grant["publicViews"][SOURCE]["detailLink"]
        cases.append(grant)

        grant = make_grant()
        grant["publicViews"][SOURCE]["detailLink"]["selector"] = "a.other"
        cases.append(grant)

        grant = make_grant()
        grant["publicViews"][SOURCE]["detailLink"]["extra"] = "x"
        cases.append(grant)

        grant = make_grant()
        grant["publicViews"][SOURCE]["detailLink"] = {"name": "详情"}
        cases.append(grant)

        grant = make_grant()
        grant["publicViews"][SOURCE]["detailLink"] = ["name", "selector"]
        cases.append(grant)

        grant = make_grant()
        grant["publicViews"][SOURCE] = None
        cases.append(grant)

        grant = make_grant()
        del grant["publicViews"][SOURCE]
        cases.append(grant)

        grant = make_grant()
        del grant["publicDetailLinks"][SOURCE]
        cases.append(grant)

        grant = make_grant()
        grant["publicDetailLinks"][SOURCE] = []
        cases.append(grant)

        grant = make_grant()
        grant["publicDetailLinks"][SOURCE] = "not-a-list"
        cases.append(grant)

        grant = make_grant()
        grant["publicDetailLinks"][SOURCE] = [TARGET_A, TARGET_A]
        cases.append(grant)

        grant = make_grant()
        grant["publicDetailLinks"][SOURCE] = [SOURCE]
        cases.append(grant)

        grant = make_grant()
        grant["publicDetailLinks"][SOURCE] = [TARGET_A, 1]
        cases.append(grant)

        grant = make_grant()
        grant["publicDetailLinks"][SOURCE].append("/lists/forged.html")
        cases.append(grant)

        for index, bad_grant in enumerate(cases):
            with self.subTest(case=index):
                self.assertPlanRejected(bad_grant)

    def test_rejects_next_same_selector_or_malformed_next(self):
        for next_decl in (
            {"name": "下一页", "selector": ANCHOR_SELECTOR},
            {"selector": ANCHOR_SELECTOR},
            ANCHOR_SELECTOR,
            {"name": "下一页"},
            {"selector": "div.next"},
            1,
        ):
            with self.subTest(next=next_decl):
                grant = make_grant()
                grant["publicViews"][SOURCE]["next"] = next_decl
                self.assertPlanRejected(grant)


class CheckedLinkValuesTests(unittest.TestCase):
    def setUp(self):
        self.plan = make_plan()

    def assertValueRejected(self, body, plan=_UNSET):
        with self.assertRaises(ValueError) as caught:
            checked_link_values(self.plan if plan is _UNSET else plan, body)
        self.assertEqual(str(caught.exception), "link-value-unconfirmed")

    def test_two_rows_return_ordered_hrefs_and_do_not_mutate_plan(self):
        before = copy.deepcopy(self.plan)
        body = wrap_html(
            '<div class="list">'
            + one_row(TARGET_A)
            + one_row(TARGET_B)
            + "</div>"
        )
        self.assertEqual(checked_link_values(self.plan, body), [TARGET_A, TARGET_B])
        self.assertEqual(self.plan, before)

    def test_three_rows_duplicate_target_comments_and_extra_class_tokens(self):
        body = wrap_html(
            '<div class="list">'
            '<div class="row featured">'
            f'<a class="item highlight" href="{TARGET_A}">Alpha<!-- keep --></a>'
            "</div>"
            '<div class="row"><!-- lead --><span>label</span>'
            f'<a class="item" href="{TARGET_B}">Beta</a></div>'
            '<div class="row">'
            f'<a class="item" href="{TARGET_A}">Alpha again</a>'
            "</div>"
            "</div>"
        )
        self.assertEqual(
            checked_link_values(self.plan, body),
            [TARGET_A, TARGET_B, TARGET_A],
        )

    def test_li_list_selector_uses_exact_css_class_matching(self):
        plan = make_plan(list_selector="li.row")
        body = wrap_html(
            '<div class="rowx"><span>not a row</span></div>'
            '<ul><li class="row">'
            f'<a class="item" href="{TARGET_A}">A</a>'
            "</li></ul>"
        )
        self.assertEqual(checked_link_values(plan, body), [TARGET_A])

    def test_accepts_html5_article_and_section_with_time_and_static_tags(self):
        article_plan = make_plan(list_selector="article.row")
        article_body = wrap_html(
            "<main>"
            '<header><time datetime="2026-12-24">2026-12-24</time></header>'
            "<nav><span>nav</span></nav>"
            "<aside><p>aside</p></aside>"
            '<article class="row">'
            "<figure><figcaption>caption</figcaption></figure>"
            f'<a class="item" href="{TARGET_A}">Alpha</a>'
            "</article>"
            "<footer><span>footer</span></footer>"
            "</main>"
        )
        self.assertEqual(checked_link_values(article_plan, article_body), [TARGET_A])

        section_plan = make_plan(list_selector="section.row")
        section_body = wrap_html(
            "<main>"
            '<section class="row">'
            '<time datetime="2026-12-24">today</time>'
            f'<a class="item" href="{TARGET_B}">Beta</a>'
            "</section>"
            "</main>",
            doctype="<!DOCTYPE html>",
        )
        self.assertEqual(checked_link_values(section_plan, section_body), [TARGET_B])

    def test_accepts_table_tr_row(self):
        plan = make_plan(list_selector="tr.row")
        body = wrap_html(
            "<table><tbody><tr class=\"row\"><td>"
            '<time datetime="2026-12-24">today</time>'
            f'<a class="item" href="{TARGET_A}">Alpha</a>'
            "</td></tr></tbody></table>"
        )
        self.assertEqual(checked_link_values(plan, body), [TARGET_A])

    def test_doctype_empty_or_standard_and_comment_pseudo_markup(self):
        no_doctype = wrap_html(one_row(TARGET_A), doctype="")
        self.assertEqual(checked_link_values(self.plan, no_doctype), [TARGET_A])

        upper_doctype = wrap_html(one_row(TARGET_B), doctype="<!DOCTYPE html>")
        self.assertEqual(checked_link_values(self.plan, upper_doctype), [TARGET_B])

        spaced_doctype = wrap_html(one_row(TARGET_A), doctype="<!DOCTYPE   html >")
        self.assertEqual(checked_link_values(self.plan, spaced_doctype), [TARGET_A])

        commented_pseudo_markup = wrap_html(
            '<!-- <!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" '
            '"http://www.w3.org/TR/html4/strict.dtd"> '
            '<a class="item" href="/lists/unknown.html">fake</a></a> -->'
            + one_row(TARGET_A)
        )
        self.assertEqual(
            checked_link_values(self.plan, commented_pseudo_markup),
            [TARGET_A],
        )

    def test_rejects_external_custom_or_multiple_doctypes(self):
        doctypes = (
            '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" '
            '"http://www.w3.org/TR/html4/strict.dtd">',
            '<!DOCTYPE html SYSTEM "about:legacy-compat">',
            '<!DOCTYPE html PUBLIC "x">',
            '<!DOCTYPE html SYSTEM "x">',
            '<!DOCTYPE foo>',
            "<!DOCTYPE html",
            '<!DOCTYPE html PUBLIC "a>b">',
            "<!DOCTYPE html><!DOCTYPE html>",
            "<!foo>",
            '<!DOCTYPE html [<!ENTITY x "y">]>',
        )
        for doctype in doctypes:
            with self.subTest(doctype=doctype):
                body = wrap_html(one_row(TARGET_A), doctype=doctype)
                self.assertValueRejected(body)

    def test_rejects_duplicate_href_and_malformed_or_unclosed_anchors(self):
        bodies = {
            "duplicate_href": wrap_html(
                '<div class="row">'
                f'<a class="item" href="{TARGET_A}" href="{TARGET_B}">A</a>'
                "</div>"
            ),
            "unclosed_anchor_div": wrap_html(
                '<div class="row">'
                f'<a class="item" href="{TARGET_A}">A</div>'
            ),
            "unclosed_anchor_eof": wrap_html(
                '<div class="row">'
                f'<a class="item" href="{TARGET_A}">A'
            ),
            "nested_anchors": wrap_html(
                '<div class="row">'
                f'<a class="item" href="{TARGET_A}">A'
                f'<a class="item" href="{TARGET_B}">B</a></a>'
                "</div>"
            ),
            "extra_closing_anchor": wrap_html(
                '<div class="row">'
                f'<a class="item" href="{TARGET_A}">A</a></a>'
                "</div>"
            ),
            "self_closing_anchor": wrap_html(
                '<div class="row">'
                f'<a class="item" href="{TARGET_A}"/></div>'
            ),
            "self_closing_anchor_space": wrap_html(
                '<div class="row">'
                f'<a class="item" href="{TARGET_A}" /></div>'
            ),
            "close_only_in_comment": wrap_html(
                '<div class="row">'
                f'<a class="item" href="{TARGET_A}">A<!-- </a> --></div>'
            ),
            "anchor_close_mismatch": wrap_html(
                '<div class="row">'
                f'<a class="item" href="{TARGET_A}">A</span></a>'
                "</div>"
            ),
            "structural_mismatch": wrap_html(
                "<div><span></div></span>" + one_row(TARGET_A)
            ),
        }
        for name, body in bodies.items():
            with self.subTest(case=name):
                self.assertValueRejected(body)

    def test_body_size_boundary_and_bad_body_types_encoding_nul(self):
        body = wrap_html(one_row(TARGET_A))
        self.assertEqual(checked_link_values(self.plan, body), [TARGET_A])

        padded = body + b" " * (98304 - len(body))
        self.assertEqual(len(padded), 98304)
        self.assertEqual(checked_link_values(self.plan, padded), [TARGET_A])

        for bad_body in (
            body.decode("utf-8"),
            bytearray(body),
            memoryview(body),
            b"",
            b"a" * 98305,
            b"<html>\xff</html>",
            b"<html>\x00</html>",
        ):
            with self.subTest(body_type=type(bad_body).__name__):
                self.assertValueRejected(bad_body)

    def test_rejects_bad_plan_shapes(self):
        base = self.plan
        bad_plans = [
            None,
            [],
            "plan",
            1,
            {key: base[key] for key in ("source", "list", "selector")},
            {**base, "extra": []},
            {**base, 1: "extra"},
            {**base, "source": "https://example.com/lists/index.html"},
            {**base, "source": "/lists/../index.html"},
            {**base, "list": "ul.row"},
            {**base, "list": "div.password"},
            {**base, "selector": "div.item"},
            {**base, "selector": "a.secret"},
            {**base, "targets": []},
            {**base, "targets": tuple(base["targets"])},
            {**base, "targets": [TARGET_A, TARGET_A]},
            {**base, "targets": [TARGET_A, 3]},
            {**base, "targets": [SOURCE]},
            {**base, "targets": ["/lists/password.html"]},
            {**base, "targets": ["https://example.com/lists/alpha-01.html"]},
            {**base, "targets": [f"/lists/item-{i}.html" for i in range(65)]},
        ]
        body = wrap_html(one_row(TARGET_A))
        for index, bad_plan in enumerate(bad_plans):
            with self.subTest(case=index):
                self.assertValueRejected(body, plan=bad_plan)

    def test_plan_accepts_64_targets_and_rejects_unknown_target_value(self):
        targets = [f"/lists/item-{index:02d}.html" for index in range(64)]
        plan = {**self.plan, "targets": targets}
        body = wrap_html(one_row(targets[0]))
        self.assertEqual(checked_link_values(plan, body), [targets[0]])

    def test_rejects_missing_multiple_cross_row_and_non_list_hits(self):
        bodies = {
            "missing": wrap_html('<div class="row"><span>no link</span></div>'),
            "multiple": wrap_html(
                one_row(TARGET_A)
                .replace("</div>", f'<a class="item" href="{TARGET_B}">B</a></div>')
            ),
            "nested_list_cross_row": wrap_html(
                '<div class="row">'
                f'<a class="item" href="{TARGET_A}">A</a>'
                '<div class="row">'
                f'<a class="item" href="{TARGET_B}">B</a>'
                "</div></div>"
            ),
            "outside_anchor_selector": wrap_html(
                one_row(TARGET_A) + f'<div class="other"><a class="item" href="{TARGET_B}">B</a></div>'
            ),
            "plain_anchor_outside": wrap_html(
                one_row(TARGET_A) + f'<div class="other"><a href="{TARGET_B}">B</a></div>'
            ),
            "extra_plain_anchor_in_row": wrap_html(
                '<div class="row">'
                f'<a class="item" href="{TARGET_A}">A</a>'
                f'<a href="{TARGET_B}">B</a>'
                "</div>"
            ),
            "wrong_anchor_class_only": wrap_html(one_row(TARGET_A, anchor_class="itemx")),
            "extra_anchor_class_in_row": wrap_html(
                '<div class="row">'
                f'<a class="item" href="{TARGET_A}">A</a>'
                f'<a class="other" href="{TARGET_B}">B</a>'
                "</div>"
            ),
            "anchor_in_other_row": wrap_html(
                one_row(TARGET_A)
                + '<div class="rowx">'
                + f'<a class="item" href="{TARGET_B}">B</a>'
                + "</div>"
            ),
        }
        for name, body in bodies.items():
            with self.subTest(case=name):
                self.assertValueRejected(body)

    def test_rejects_too_many_rows_and_anchor_children(self):
        many_rows = wrap_html("".join(one_row(TARGET_A) for _ in range(121)))
        self.assertValueRejected(many_rows)

        nested_child = wrap_html(
            '<div class="row"><a class="item" href="'
            + TARGET_A
            + '"><span>child</span></a></div>'
        )
        self.assertValueRejected(nested_child)

        comment_child = wrap_html(
            '<div class="row"><a class="item" href="'
            + TARGET_A
            + '">A<!-- allowed --></a></div>'
        )
        self.assertEqual(checked_link_values(self.plan, comment_child), [TARGET_A])

    def test_rejects_all_active_or_resource_tags(self):
        snippets = {
            "script": "<script>alert(1)</script>",
            "style": "<style>div{}</style>",
            "iframe": "<iframe></iframe>",
            "frame": "<frame>",
            "frameset": "<frameset></frameset>",
            "object": "<object></object>",
            "embed": "<embed>",
            "form": "<form></form>",
            "input": "<input>",
            "button": "<button>go</button>",
            "textarea": "<textarea>x</textarea>",
            "select": "<select></select>",
            "link": '<link rel="stylesheet">',
            "svg": "<svg></svg>",
            "math": "<math></math>",
            "template": "<template></template>",
            "noscript": "<noscript>x</noscript>",
            "canvas": "<canvas></canvas>",
            "audio": "<audio></audio>",
            "video": "<video></video>",
            "base": "<base>",
            "img": '<img alt="x">',
            "picture": "<picture></picture>",
            "source": "<source>",
            "track": "<track>",
        }
        for tag, snippet in snippets.items():
            with self.subTest(tag=tag):
                body = wrap_html(
                    '<div class="row">'
                    f'<a class="item" href="{TARGET_A}">A</a>'
                    + snippet
                    + "</div>"
                )
                self.assertValueRejected(body)

    def test_rejects_active_attributes_on_any_element(self):
        attributes = (
            'onclick="x()"',
            'ONLOAD="x()"',
            'onmouseover="x()"',
            'src="/x.png"',
            'srcset="/x.png 1x"',
            'action="/x"',
            'http-equiv="refresh"',
            'style="color:red"',
            "hidden",
            'aria-hidden="true"',
            "inert",
            'formaction="/x"',
            'poster="/x.png"',
            'ping="/x"',
            'background="/x.png"',
            'manifest="/x"',
        )
        for attribute in attributes:
            with self.subTest(attribute=attribute):
                body = wrap_html(
                    f'<div class="row" {attribute}>'
                    f'<a class="item" href="{TARGET_A}">A</a>'
                    "</div>"
                )
                self.assertValueRejected(body)

    def test_rejects_unknown_anchor_attributes_and_other_href(self):
        extra_attrs = (
            ' target="_blank"',
            " download",
            " disabled",
            ' data-x="1"',
            ' rel="noopener"',
            ' id="x"',
            ' title="x"',
            ' ping="/track"',
        )
        for extra in extra_attrs:
            with self.subTest(attr=extra):
                body = wrap_html(one_row(TARGET_A, anchor_attrs=extra))
                self.assertValueRejected(body)

        bodies = (
            wrap_html(
                '<div class="row" href="/lists/alpha-01.html">'
                f'<a class="item" href="{TARGET_A}">A</a>'
                "</div>"
            ),
            wrap_html(
                '<div class="row" xlink:href="/lists/alpha-01.html">'
                f'<a class="item" href="{TARGET_A}">A</a>'
                "</div>"
            ),
            wrap_html('<div class="row"><a href="' + TARGET_A + '">A</a></div>'),
            wrap_html('<div class="row"><a class="item">A</a></div>'),
            wrap_html(one_row("https://example.com/lists/alpha-01.html")),
            wrap_html(one_row(SOURCE)),
            wrap_html(one_row("/lists/unknown.html")),
            wrap_html(one_row(TARGET_A + "?x=1")),
            wrap_html(one_row(" " + TARGET_A)),
            wrap_html(one_row(TARGET_A + " ")),
            wrap_html(one_row(TARGET_A + "#frag")),
        )
        for index, body in enumerate(bodies):
            with self.subTest(case=index):
                self.assertValueRejected(body)

    def test_rejects_malformed_html_duplicate_attrs_and_processing_instruction(self):
        duplicate_attr = wrap_html(
            '<div class="row">'
            f'<a class="item" class="other" href="{TARGET_A}">A</a>'
            "</div>"
        )
        self.assertValueRejected(duplicate_attr)

        pi_body = wrap_html(
            one_row(TARGET_A) + '<?xml-stylesheet href="/x.css"?>'
        )
        self.assertValueRejected(pi_body)

        malformed_pi = wrap_html(one_row(TARGET_A) + "<?bad")
        self.assertValueRejected(malformed_pi)

        duplicate_div_attr = wrap_html(
            '<div class="row" id="first" id="second">'
            f'<a class="item" href="{TARGET_A}">A</a>'
            "</div>"
        )
        self.assertValueRejected(duplicate_div_attr)

    def test_no_partial_result_when_a_later_row_fails(self):
        body = wrap_html(one_row(TARGET_A) + one_row("/lists/unknown.html"))
        self.assertValueRejected(body)


if __name__ == "__main__":
    unittest.main()