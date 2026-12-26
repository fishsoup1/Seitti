#!/usr/bin/env python3
"""Entry point for the isolated Phase 3 standard-Playwright worker."""

from __future__ import annotations

import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from opensilk_phase3_worker.browser_worker import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main())