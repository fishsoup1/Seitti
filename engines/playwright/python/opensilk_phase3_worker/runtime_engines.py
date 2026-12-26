"""Install managed browser engines into OpenSilk's runtime engine directory."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

CAMOUCAT_VERSION = "159.0-beta.48"
CAMOUCAT_ZIP_NAME = "camoucat-159.0-beta.48-win.x86_64.zip"
CAMOUCAT_URL = (
    "https://github.com/daijro/camoucat/releases/download/"
    f"v{CAMOUCAT_VERSION}/{CAMOUCAT_ZIP_NAME}"
)
CAMOUCAT_SHA256 = "680adb4fe1f55bfd558a37fe7066ec9f1fa399f618b48e8c0387a24e59661e03"
CAMOUCAT_SIZE = 1_354_248_940
CAMOUCAT_PYTHON_REQUIREMENT = "camoucat==0.5.12"
CAMOUCAT_PYTHON_DIRNAME = "python"
PLAYWRIGHT_BROWSERS_DIRNAME = "playwright"

# Firefox keeps Playwright's own build layout under the managed engine root.
FIREFOX_EXE_REL = "firefox/firefox.exe"


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _find_file(root: Path, name: str, max_depth: int = 5) -> Path | None:
    root = root.resolve()
    if not root.is_dir():
        return None
    for current, dirs, files in os.walk(root):
        depth = len(Path(current).relative_to(root).parts)
        if depth >= max_depth:
            dirs[:] = []
        if name.lower() in (entry.lower() for entry in files):
            return Path(current) / name
    return None


def _download(url: str, target: Path, expected_size: int) -> None:
    request = urllib.request.Request(
        url,
        headers={"User-Agent": "OpenSilk-RuntimeEngineInstaller/1.0"},
    )
    with urllib.request.urlopen(request, timeout=120) as response, target.open("wb") as out:
        total = 0
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
            total += len(chunk)
            if total > expected_size:
                raise RuntimeError("下载内容超过预期大小")
    if target.stat().st_size != expected_size:
        raise RuntimeError(
            f"下载文件大小不符：期望 {expected_size}，实际 {target.stat().st_size}"
        )


def _extract_zip(zip_path: Path, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    dest_resolved = dest.resolve()
    with zipfile.ZipFile(zip_path) as archive:
        for member in archive.infolist():
            target = (dest / member.filename).resolve()
            if dest_resolved not in target.parents and target != dest_resolved:
                raise RuntimeError(f"压缩包包含越界路径: {member.filename}")
        archive.extractall(dest)


def _camoucat_python_ready(target: Path) -> bool:
    return (
        (target / "camoucat").is_dir()
        and (target / "camoucore").is_dir()
        and (target / "playwright").is_dir()
        and any(target.glob("camoucat-*.dist-info"))
        and any(target.glob("camoucore-*.dist-info"))
        and any(target.glob("playwright-*.dist-info"))
    )


def _run_installer(cmd: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )


def ensure_camoucat_python(engine_root: Path) -> Path:
    """Install an isolated Camoucat Python runtime (pinned Playwright <1.63).

    The host .venv may carry a newer Playwright; camoucore's driver patches
    break on it, so the managed engine keeps its own dependency tree.
    """
    target = engine_root / CAMOUCAT_PYTHON_DIRNAME
    if _camoucat_python_ready(target):
        return target
    engine_root.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".python-staging-", dir=str(engine_root)))
    try:
        pip_check = _run_installer([sys.executable, "-m", "pip", "--version"])
        if pip_check.returncode == 0:
            cmd = [
                sys.executable,
                "-m",
                "pip",
                "install",
                "--disable-pip-version-check",
                "--no-input",
                "--target",
                str(staging),
                CAMOUCAT_PYTHON_REQUIREMENT,
            ]
            installer = "pip"
        else:
            uv = shutil.which("uv")
            if uv is None:
                raise RuntimeError(
                    "Camoucat 需要独立的 Python 运行时依赖，但当前解释器没有 pip 且 PATH 中未找到 uv；"
                    "请为 Python 安装 pip 或安装 uv 后重试"
                )
            cmd = [
                uv,
                "pip",
                "install",
                "--python",
                sys.executable,
                "--target",
                str(staging),
                CAMOUCAT_PYTHON_REQUIREMENT,
            ]
            installer = "uv"
        result = _run_installer(cmd)
        if result.returncode != 0:
            detail = (result.stdout or "").strip()[-1500:] or f"exit code {result.returncode}"
            raise RuntimeError(f"Camoucat Python 依赖安装失败（{installer}）: {detail}")
        if not _camoucat_python_ready(staging):
            raise RuntimeError("Camoucat Python 依赖安装后缺少 camoucat/camoucore/playwright 包")
        if target.exists():
            shutil.rmtree(target)
        os.replace(staging, target)
        return target
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def install_camoucat(engine_root: Path) -> dict[str, Any]:
    version_dir = engine_root / "camoucat" / CAMOUCAT_VERSION
    existing = _find_file(version_dir, "camoucat.exe")
    if existing is None:
        engine_root.mkdir(parents=True, exist_ok=True)
        temp_dir = Path(tempfile.mkdtemp(prefix=".camoucat-download-", dir=str(engine_root)))
        zip_path = temp_dir / CAMOUCAT_ZIP_NAME
        try:
            _download(CAMOUCAT_URL, zip_path, CAMOUCAT_SIZE)
            actual = _sha256_file(zip_path)
            if actual.lower() != CAMOUCAT_SHA256:
                raise RuntimeError(
                    f"Camoucat 安装包 SHA-256 校验失败：期望 {CAMOUCAT_SHA256}，实际 {actual}"
                )
            staging = engine_root / "camoucat" / f".staging-{os.getpid()}"
            if staging.exists():
                shutil.rmtree(staging)
            _extract_zip(zip_path, staging)
            executable = _find_file(staging, "camoucat.exe")
            if executable is None:
                raise RuntimeError("Camoucat 安装包中未找到 camoucat.exe")
            if version_dir.exists():
                shutil.rmtree(version_dir)
            version_dir.parent.mkdir(parents=True, exist_ok=True)
            os.replace(staging, version_dir)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)
    installed = _find_file(version_dir, "camoucat.exe")
    if installed is None:
        raise RuntimeError("安装 Camoucat 后未找到 camoucat.exe")
    python_dir = ensure_camoucat_python(engine_root)
    return {
        "engine": "camoucat",
        "installed": True,
        "executable": str(installed),
        "python_runtime": str(python_dir),
    }


def install_firefox(engine_root: Path) -> dict[str, Any]:
    browsers_dir = engine_root / PLAYWRIGHT_BROWSERS_DIRNAME
    existing = _find_file(browsers_dir, "firefox.exe")
    if existing is not None:
        return {"engine": "firefox", "installed": True, "executable": str(existing)}
    browsers_dir.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env["PLAYWRIGHT_BROWSERS_PATH"] = str(browsers_dir)
    env.setdefault("PLAYWRIGHT_SKIP_BROWSER_GC", "1")
    result = subprocess.run(
        [sys.executable, "-m", "playwright", "install", "firefox"],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if result.returncode != 0:
        detail = (result.stdout or "").strip()[-1500:] or f"exit code {result.returncode}"
        raise RuntimeError(f"Playwright Firefox 安装失败: {detail}")
    installed = _find_file(browsers_dir, "firefox.exe")
    if installed is None:
        raise RuntimeError("Playwright Firefox 安装后未找到 firefox.exe")
    return {"engine": "firefox", "installed": True, "executable": str(installed)}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="OpenSilk runtime engine installer")
    parser.add_argument("--engine-root", required=True)
    parser.add_argument("--engine", choices=("camoucat", "firefox"), required=True)
    args = parser.parse_args(argv)
    root = Path(args.engine_root).resolve()
    try:
        if args.engine == "camoucat":
            result = install_camoucat(root)
        else:
            result = install_firefox(root)
    except Exception as exc:  # noqa: BLE001 - reported as CLI failure
        print(json.dumps({"engine": args.engine, "installed": False, "error": str(exc)}))
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())