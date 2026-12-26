"""R3 isolated UI acceptance for the runtime-environment selector.

Builds nothing at test time: it loads the minimal exported selector fixture
(`phase4/tests/r3_ui/dist/r3_selector.js`, a standalone esbuild bundle of the
real selector module and real LocalParallelDemoPanel) over a local HTTP server.
It never bundles or executes the full `web/ui.js`, never opens a real app
window, and uses harmless fixed scenarios with a stub `invokeHost`.
"""

from __future__ import annotations

import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from playwright.sync_api import sync_playwright

TESTS_R3 = Path(__file__).resolve().parent
PHASE4_PY = TESTS_R3.parent
PHASE4_ROOT = PHASE4_PY.parent
REPO_ROOT = PHASE4_ROOT.parent
sys.path.insert(0, str(PHASE4_PY / "tests"))
import support as A  # noqa: E402

DIST = PHASE4_ROOT / "tests" / "r3_ui" / "dist"
FIXTURE_JS = DIST / "r3_selector.js"
FIXTURE_CSS = DIST / "r3_selector.css"

HTML = """<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenSilk R3 Isolated Selector Fixture</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/r3_selector.css">
</head>
<body>
<div id="root"></div>
<script src="/r3_selector.js"></script>
</body>
</html>
"""


class FixtureServer:
    def __init__(self) -> None:
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, _format: str, *_args: object) -> None:
                return

            def do_GET(self) -> None:  # noqa: N802
                path = self.path.split("?", 1)[0]
                if path in ("/", "/index.html"):
                    body, ctype = HTML.encode("utf-8"), "text/html; charset=utf-8"
                elif path == "/r3_selector.js":
                    body, ctype = FIXTURE_JS.read_bytes(), "text/javascript; charset=utf-8"
                elif path == "/r3_selector.css":
                    body, ctype = FIXTURE_CSS.read_bytes(), "text/css; charset=utf-8"
                else:
                    body, ctype = b"not found", "text/plain; charset=utf-8"
                self.send_response(200 if ctype != "text/plain; charset=utf-8" else 404)
                self.send_header("Content-Type", ctype)
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._httpd.daemon_threads = True
        self.port = int(self._httpd.server_address[1])
        self.origin = f"http://127.0.0.1:{self.port}"
        self._thread = threading.Thread(
            target=self._httpd.serve_forever,
            kwargs={"poll_interval": 0.05},
            daemon=True,
        )
        self._thread.start()

    def close(self) -> None:
        try:
            self._httpd.shutdown()
            self._httpd.server_close()
        except Exception:
            pass
        self._thread.join(timeout=2.0)


ENV_A = {
    "id": "env-a",
    "name": "Chrome 默认 A",
    "browser_kind": "chrome",
    "browser_path": "C:/secret/not-for-ui/chrome.exe",
    "window_mode": "headless",
    "enabled": True,
    "is_default": True,
    "revision": 3,
}
ENV_B = {
    "id": "env-b",
    "name": "Chrome 已禁用 B",
    "browser_kind": "chrome",
    "window_mode": "headless",
    "enabled": False,
    "is_default": False,
    "revision": 2,
}
ENV_C = {
    "id": "env-c",
    "name": "Chrome 显式 C",
    "browser_kind": "chrome",
    "window_mode": "visible",
    "enabled": True,
    "is_default": False,
    "revision": 1,
}
ENV_EDGE = {
    "id": "env-edge",
    "name": "缺失 Edge",
    "browser_kind": "edge",
    "window_mode": "headless",
    "enabled": True,
    "is_default": False,
    "revision": 4,
}


class R3SelectorUiAcceptance(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if not FIXTURE_JS.exists() or not FIXTURE_CSS.exists():
            raise AssertionError(
                "R3 UI fixture bundle missing; run `node phase4/tests/r3_ui/build_r3_ui.mjs`"
            )
        cls.server = FixtureServer()
        cls.pw = sync_playwright().start()
        kwargs: dict[str, Any] = {"headless": True}
        executable = A.P3.local_chromium_executable()
        if executable:
            kwargs["executable_path"] = executable
        cls.browser = cls.pw.chromium.launch(**kwargs)
        cls.context = cls.browser.new_context(viewport={"width": 1280, "height": 900}, locale="zh-CN")

    @classmethod
    def tearDownClass(cls) -> None:
        cls.context.close()
        cls.browser.close()
        cls.pw.stop()
        cls.server.close()

    def setUp(self) -> None:
        self.pages: list[Any] = []

    def tearDown(self) -> None:
        for page in self.pages:
            try:
                page.close()
            except Exception:
                pass

    def open_scenario(self, scenario: dict[str, Any]) -> Any:
        page = self.context.new_page()
        self.pages.append(page)
        errors: list[str] = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page._r3_errors = errors  # type: ignore[attr-defined]
        page.add_init_script(
            "window.__R3_UI__ = " + json.dumps(scenario, ensure_ascii=False) + ";"
        )
        page.goto(self.server.origin + "/", wait_until="load")
        page.wait_for_selector("#root > div", timeout=15000)
        return page

    def close_page(self, page: Any) -> None:
        self.assertEqual(page._r3_errors, [])
        page.close()

    def assert_no_page_errors(self, page: Any) -> None:
        self.assertEqual(page._r3_errors, [])

    # ------------------------------------------------------------------
    # Selector fixture scenarios
    # ------------------------------------------------------------------
    def test_01_no_saved_environment_shows_settings_guidance_and_blocks(self) -> None:
        page = self.open_scenario({"mode": "selector", "environments": []})
        page.locator('[data-testid="lp-runtime-environment-field"]').wait_for(state="visible")
        text = page.locator('[data-testid="lp-runtime-no-environment"]').inner_text()
        self.assertIn("尚未保存任何运行环境", text)
        self.assertIn("设置 → 运行环境", text)
        self.assertIn("不会静默回退", text)
        settings = page.locator('[data-testid="lp-runtime-open-settings"]')
        self.assertIn("前往 设置 → 运行环境", settings.inner_text())
        settings.click()
        page.locator('[data-testid="lp-runtime-refresh"]').click()
        calls = page.evaluate("() => window.__r3Calls")
        self.assertEqual(calls["settings"], 1)
        self.assertEqual(calls["retries"], 1)
        issue = page.locator('[data-testid="r3-issue"]').inner_text()
        self.assertIn("尚未保存任何运行环境", issue)
        preview = json.loads(page.locator('[data-testid="r3-request-preview"]').inner_text())
        self.assertEqual(preview, {})
        self.assertEqual(page.locator('[data-testid="lp-runtime-environment-blocked"]').count(), 0)
        self.assert_no_page_errors(page)
        self.close_page(page)

    def test_02_default_and_explicit_payloads_carry_displayed_revisions(self) -> None:
        page = self.open_scenario(
            {
                "mode": "selector",
                "environments": [ENV_A, ENV_B, ENV_C, ENV_EDGE],
                "initialValue": "default",
            }
        )
        page.locator('[data-testid="lp-runtime-environment"]').wait_for(state="visible")
        self.assertEqual(page.locator('[data-testid="lp-runtime-environment-blocked"]').count(), 0)
        preview = json.loads(page.locator('[data-testid="r3-request-preview"]').inner_text())
        self.assertEqual(
            preview,
            {"expected_default_environment_id": "env-a", "expected_default_revision": 3},
        )
        self.assertNotIn("browser_path", page.locator('[data-testid="r3-request-preview"]').inner_text())
        select = page.locator('[data-testid="lp-runtime-environment"]')
        self.assertTrue(select.locator('option[value="env-b"]').is_disabled())
        select.select_option("env-c")
        preview = json.loads(page.locator('[data-testid="r3-request-preview"]').inner_text())
        self.assertEqual(preview, {"environment_id": "env-c", "expected_revision": 1})
        self.assertEqual(page.locator('[data-testid="lp-runtime-environment-blocked"]').count(), 0)
        select.select_option("env-a")
        preview = json.loads(page.locator('[data-testid="r3-request-preview"]').inner_text())
        self.assertEqual(preview, {"environment_id": "env-a", "expected_revision": 3})
        calls = page.evaluate("() => window.__r3Calls")
        self.assertEqual(calls["changes"], ["env-c", "env-a"])
        self.assertIn("旧版兼容", page.locator('[data-testid="lp-runtime-mode-note"]').inner_text())
        self.assert_no_page_errors(page)
        self.close_page(page)

    def test_03_disabled_missing_no_default_missing_revision_loading_error_and_active(self) -> None:
        # Disabled explicit pick.
        page = self.open_scenario(
            {
                "mode": "selector",
                "environments": [ENV_A, ENV_B],
                "initialValue": "env-b",
            }
        )
        blocked = page.locator('[data-testid="lp-runtime-environment-blocked"]').inner_text()
        self.assertIn("已禁用", blocked)
        self.assertIn("不会自动改用默认或其他浏览器", blocked)
        self.assertIn("已禁用", page.locator('[data-testid="r3-issue"]').inner_text())
        self.assert_no_page_errors(page)
        self.close_page(page)

        # Deleted/missing explicit selection.
        page = self.open_scenario(
            {"mode": "selector", "environments": [ENV_A], "initialValue": "env-gone"}
        )
        blocked = page.locator('[data-testid="lp-runtime-environment-blocked"]').inner_text()
        self.assertIn("已不存在", blocked)
        self.assertIn("请刷新后重新选择", blocked)
        self.assert_no_page_errors(page)
        self.close_page(page)

        # Saved environments exist, but none is default.
        no_default_env = dict(ENV_A, is_default=False)
        page = self.open_scenario(
            {"mode": "selector", "environments": [no_default_env], "initialValue": "default"}
        )
        blocked = page.locator('[data-testid="lp-runtime-environment-blocked"]').inner_text()
        self.assertIn("尚未指定默认运行环境", blocked)
        self.assertIn("不会自动改用其他浏览器", blocked)
        self.assertEqual(
            json.loads(page.locator('[data-testid="r3-request-preview"]').inner_text()), {}
        )
        self.assert_no_page_errors(page)
        self.close_page(page)

        # Missing revision must not send an unconfirmed request.
        no_rev_env = {k: v for k, v in ENV_A.items() if k != "revision"}
        page = self.open_scenario(
            {"mode": "selector", "environments": [no_rev_env], "initialValue": "default"}
        )
        blocked = page.locator('[data-testid="lp-runtime-environment-blocked"]').inner_text()
        self.assertIn("缺少配置版本信息", blocked)
        self.assertIn("刷新", blocked)
        self.assert_no_page_errors(page)
        self.close_page(page)

        # Loading state.
        page = self.open_scenario({"mode": "selector", "environments": [], "loading": True})
        self.assertIn("正在读取设置中保存的运行环境", page.locator('[data-testid="lp-runtime-loading"]').inner_text())
        self.assertTrue(page.locator('[data-testid="lp-runtime-environment"]').is_disabled())
        self.assertEqual(page.locator('[data-testid="lp-runtime-no-environment"]').count(), 0)
        self.assert_no_page_errors(page)
        self.close_page(page)

        # Load error state.
        page = self.open_scenario(
            {"mode": "selector", "environments": [], "loadError": "设置桥暂不可用"}
        )
        error_text = page.locator('[data-testid="lp-runtime-environment-error"]').inner_text()
        self.assertIn("读取运行环境失败", error_text)
        self.assertIn("设置桥暂不可用", error_text)
        self.assertTrue(page.locator('[data-testid="lp-runtime-environment"]').is_disabled())
        self.assert_no_page_errors(page)
        self.close_page(page)

        # Active run note: selection/settings changes affect only the next run.
        page = self.open_scenario(
            {
                "mode": "selector",
                "environments": [ENV_A],
                "active": True,
                "activeRunLabel": "Chrome 默认 A",
            }
        )
        note = page.locator('[data-testid="lp-runtime-active-note"]').inner_text()
        self.assertIn("不可变快照", note)
        self.assertIn("Chrome 默认 A", note)
        self.assertIn("不影响当前 run", note)
        self.assert_no_page_errors(page)
        self.close_page(page)

    def test_04_run_binding_text_legacy_http_and_selected_runtime(self) -> None:
        page = self.open_scenario(
            {
                "mode": "selector",
                "environments": [ENV_A],
                "runtimeCases": [
                    {
                        "workerKind": "browser",
                        "runtime": {
                            "contract": "r3.runtime_environment_v1",
                            "selection": "explicit",
                            "snapshot_id": "12345678-aaaa-bbbb-cccc-1234567890ab",
                            "environment_id": "env-c",
                            "environment_name": "Chrome 显式 C",
                            "browser_kind": "chrome",
                            "window_mode": "headless",
                            "snapshot_created_at_ms": 1234,
                        },
                        "profileCleaned": True,
                    },
                    {"workerKind": "browser", "runtime": None},
                    {"workerKind": "http", "runtime": None},
                ],
            }
        )
        selected = page.locator('[data-testid="r3-run-case-0"]')
        self.assertEqual(selected.get_attribute("data-legacy"), "false")
        selected_text = selected.inner_text()
        self.assertIn("Chrome 显式 C", selected_text)
        self.assertIn("本次显式选择", selected_text)
        self.assertIn("无头", selected_text)
        self.assertIn("快照 12345678", selected_text)
        self.assertIn("临时配置已清理", selected_text)
        legacy = page.locator('[data-testid="r3-run-case-1"]')
        self.assertEqual(legacy.get_attribute("data-legacy"), "true")
        legacy_text = legacy.inner_text()
        self.assertIn("旧版兼容浏览器运行", legacy_text)
        self.assertIn("不是本次用户所选运行环境", legacy_text)
        http = page.locator('[data-testid="r3-run-case-2"]')
        self.assertEqual(http.get_attribute("data-legacy"), "false")
        self.assertIn("HTTP 静态请求池不使用浏览器运行环境", http.inner_text())
        self.assert_no_page_errors(page)
        self.close_page(page)

    # ------------------------------------------------------------------
    # Minimal real LocalParallelDemoPanel fixture with stub host
    # ------------------------------------------------------------------
    def _wait_panel_ready(self, page: Any) -> None:
        page.locator('[data-testid="local-parallel-demo-panel"]').wait_for(state="visible", timeout=15000)
        page.wait_for_function(
            """() => document.querySelector('[data-testid="lp-state-pill"]')?.textContent?.includes('已开启')""",
            timeout=15000,
        )

    def _fill_panel_urls(self, page: Any, urls: list[str]) -> None:
        page.locator('[data-testid="lp-urls"]').fill("\n".join(urls))
        page.locator('[data-testid="lp-requested-concurrency"]').fill(str(len(urls)))
        page.locator('[data-testid="lp-authorize-site"]').check()
        page.locator('[data-testid="lp-site-max"]').fill(str(len(urls)))
        page.locator('[data-testid="lp-site-interval"]').fill("0")

    def _panel_calls(self, page: Any) -> list[dict[str, Any]]:
        return page.evaluate("() => window.__r3PanelCalls")

    def test_05_panel_browser_shows_selector_and_blocks_no_saved_environment(self) -> None:
        page = self.open_scenario({"mode": "panel", "environments": []})
        self._wait_panel_ready(page)
        page.locator('[data-testid="lp-runtime-environment-field"]').wait_for(state="visible", timeout=15000)
        page.locator('[data-testid="lp-runtime-no-environment"]').wait_for(state="visible", timeout=15000)
        self._fill_panel_urls(page, ["http://127.0.0.1:43123/browser/page/0"])
        page.locator('[data-testid="lp-start"]').click()
        page.locator('[data-testid="lp-error"]').wait_for(state="visible", timeout=10000)
        error_text = page.locator('[data-testid="lp-error"]').inner_text()
        self.assertIn("尚未保存任何运行环境", error_text)
        self.assertIn("设置 → 运行环境", error_text)
        calls = self._panel_calls(page)
        commands = [c["command"] for c in calls]
        self.assertIn("runtime_environment_list", commands)
        self.assertNotIn("local_parallel_demo_start", commands)
        runtime_list_calls = [c for c in calls if c["command"] == "runtime_environment_list"]
        self.assertEqual(runtime_list_calls[0]["args"], {})
        self.assert_no_page_errors(page)
        self.close_page(page)

    def test_06_panel_default_and_explicit_start_specs_reset_to_default(self) -> None:
        page = self.open_scenario(
            {
                "mode": "panel",
                "environments": [ENV_A, ENV_B, ENV_C],
            }
        )
        self._wait_panel_ready(page)
        page.locator('[data-testid="lp-runtime-environment-field"]').wait_for(state="visible", timeout=15000)
        select = page.locator('[data-testid="lp-runtime-environment"]')
        self.assertEqual(select.input_value(), "default")
        self._fill_panel_urls(
            page,
            [
                "http://127.0.0.1:43123/browser/page/0",
                "http://127.0.0.1:43123/browser/page/2",
            ],
        )
        page.locator('[data-testid="lp-start"]').click()
        page.wait_for_function(
            "() => (window.__r3PanelCalls || []).filter(c => c.command === 'local_parallel_demo_start').length >= 1",
            timeout=10000,
        )
        calls = self._panel_calls(page)
        starts = [c for c in calls if c["command"] == "local_parallel_demo_start"]
        first_spec = starts[0]["args"]["spec"]
        self.assertEqual(
            first_spec["runtime_selection"],
            {"expected_default_environment_id": "env-a", "expected_default_revision": 3},
        )
        serialized = json.dumps(first_spec, ensure_ascii=False)
        for forbidden in (
            "executable",
            "profile_dir",
            "shell_args",
            "connection_endpoint",
            "snapshot_id",
            "browser_path",
        ):
            self.assertNotIn(forbidden, serialized)
        self.assertEqual(select.input_value(), "default")

        # Explicit pick overrides only this run, then resets back to default after acceptance.
        select.select_option("env-c")
        page.wait_for_function(
            "() => document.querySelector('[data-testid=\"lp-runtime-environment\"]')?.value === 'env-c'"
        )
        page.locator('[data-testid="lp-start"]').click()
        page.wait_for_function(
            "() => (window.__r3PanelCalls || []).filter(c => c.command === 'local_parallel_demo_start').length >= 2",
            timeout=10000,
        )
        calls = self._panel_calls(page)
        starts = [c for c in calls if c["command"] == "local_parallel_demo_start"]
        second_spec = starts[1]["args"]["spec"]
        self.assertEqual(
            second_spec["runtime_selection"],
            {"environment_id": "env-c", "expected_revision": 1},
        )
        page.wait_for_function(
            "() => document.querySelector('[data-testid=\"lp-runtime-environment\"]')?.value === 'default'",
            timeout=10000,
        )
        self.assert_no_page_errors(page)
        self.close_page(page)

    def test_07_panel_http_hides_selector_and_sends_no_runtime_selection(self) -> None:
        page = self.open_scenario({"mode": "panel", "environments": []})
        self._wait_panel_ready(page)
        page.locator('[data-testid="lp-worker-kind"]').select_option("http")
        page.wait_for_function(
            "() => !document.querySelector('[data-testid=\"lp-runtime-environment-field\"]')",
            timeout=10000,
        )
        self.assertEqual(page.locator('[data-testid="lp-runtime-environment-field"]').count(), 0)
        self.assertEqual(page.locator('[data-testid="lp-runtime-no-environment"]').count(), 0)
        self.assertFalse(page.locator('[data-testid="lp-error"]').is_visible())
        self._fill_panel_urls(
            page,
            [
                "http://127.0.0.1:43123/page/0",
                "http://127.0.0.1:43123/page/2",
            ],
        )
        page.locator('[data-testid="lp-start"]').click()
        page.wait_for_function(
            "() => (window.__r3PanelCalls || []).some(c => c.command === 'local_parallel_demo_start')",
            timeout=10000,
        )
        calls = self._panel_calls(page)
        start = [c for c in calls if c["command"] == "local_parallel_demo_start"][0]
        spec = start["args"]["spec"]
        self.assertEqual(spec["worker_kind"], "http")
        self.assertNotIn("runtime_selection", spec)
        self.assert_no_page_errors(page)
        self.close_page(page)

    # ------------------------------------------------------------------
    # Static wiring source proof (actual product files, not fixture copies)
    # ------------------------------------------------------------------
    def test_08_static_actual_wiring_and_no_untrusted_input_fields(self) -> None:
        panel = (REPO_ROOT / "web" / "flow-workbench" / "LocalParallelDemoPanel.tsx").read_text(
            encoding="utf-8"
        )
        selector = (
            REPO_ROOT / "web" / "flow-workbench" / "runtime-environment-selection.tsx"
        ).read_text(encoding="utf-8")
        self.assertIn("from './runtime-environment-selection'", panel)
        self.assertIn("<RuntimeEnvironmentSelector", panel)
        self.assertIn("invokeHost('runtime_environment_list', {})", panel)
        self.assertIn("if (!invokeHost || workerKind !== 'browser') return", panel)
        self.assertIn("workerKind === 'browser' && (", panel)
        self.assertIn("spec.runtime_selection = buildRuntimeSelectionRequest(runtimeSelection, runtimeEnvironments)", panel)
        self.assertIn("runtimeSelectionIssue(runtimeEnvironments, runtimeSelection)", panel)
        self.assertIn('data-testid="lp-run-runtime"', panel)
        self.assertIn("runtimeRunBindingText(run.worker_kind, run.runtime)", panel)
        # runtime_selection is assigned only inside the browser branch of buildStartSpec.
        build_start = panel[panel.index("const buildStartSpec"):panel.index("const handleStart")]
        self.assertEqual(build_start.count("runtime_selection ="), 1)
        browser_branch = build_start[build_start.index("if (workerKind === 'browser')"):]
        self.assertIn("spec.runtime_selection = buildRuntimeSelectionRequest", browser_branch)
        self.assertNotIn("runtime_selection", build_start[: build_start.index("if (workerKind === 'browser')")])

        # Selector module exposes only displayed settings identity/revision pairs.
        payload_type = selector[
            selector.index("export type RuntimeSelectionRequestPayload")
            : selector.index("export const DEFAULT_RUNTIME_SELECTION")
        ]
        self.assertIn("environment_id?: string", payload_type)
        self.assertIn("expected_revision?: number", payload_type)
        self.assertIn("expected_default_environment_id?: string", payload_type)
        self.assertIn("expected_default_revision?: number", payload_type)
        for forbidden in ("executable", "profile_dir", "browser_path", "shell_args", "connection_endpoint", "snapshot_id"):
            self.assertNotIn(forbidden, payload_type)
        self.assertNotIn("browser_path", selector)
        self.assertNotIn("fetch(", selector)
        self.assertNotIn("invoke(", selector)
        self.assertIn("expected_default_environment_id: defaultEnv.id", selector)
        self.assertIn("expected_revision:", selector)
        self.assertIn("旧版兼容浏览器运行（未绑定运行环境快照；不是本次用户所选运行环境）", selector)
        # Never calls a dangerous or unsupported IPC in the selector module.
        for forbidden_command in (
            "local_parallel_demo_start",
            "runtime_environment_update",
            "runtime_environment_create",
            "runtime_environment_delete",
        ):
            self.assertNotIn(forbidden_command, selector)
        # Static check that the R2 settings module (immutable for R3) still owns the shared origin guard.
        r2 = (REPO_ROOT / "src" / "runtime_environments_commands.rs").read_text(encoding="utf-8")
        self.assertIn("pub fn ensure_main_origin(label: &str, url: &tauri::Url)", r2)
        self.assertIn("pub fn resolve_app_data_root(app: &AppHandle)", r2)


if __name__ == "__main__":
    unittest.main(verbosity=2)