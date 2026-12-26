"""Isolated-mode bootstrap for the Phase 2 Scrapy worker.

Rust launches this script with `python -I -B` and only the protocol arguments.
No database path, project environment or credentials are passed.
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from opensilk_phase2_worker.worker import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())