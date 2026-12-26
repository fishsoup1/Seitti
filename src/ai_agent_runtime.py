"""Per-run model budgets and read-only preview checkpoints."""
import time
import re


class RunBudget:
    def __init__(self, cfg):
        fast = cfg.get("serviceTier") == "fast"
        self.deadline = time.monotonic() + (60 if fast else 300)
        self.max_calls = 3 if fast else 10
        self.max_tokens = 20_000 if fast else 100_000
        self.calls = 0

    def wrap(self, call, bridge, estimate):
        # The failover chain calls this for every provider, including failed ones.
        def guarded(model, system, prompt, timeout, **kwargs):
            if bridge.stop_requested():
                raise RuntimeError("EMERGENCY_STOPPED")
            remaining = self.deadline - time.monotonic()
            if remaining < 1:
                raise RuntimeError("BUDGET_TIME")
            if self.calls >= self.max_calls:
                raise RuntimeError("BUDGET_CALLS")
            if bridge.total_tokens + estimate(system) + estimate(prompt) > self.max_tokens:
                raise RuntimeError("BUDGET_TOKENS")
            self.calls += 1
            if getattr(bridge, "progress", None):
                bridge.progress.record("calling")
            return call(model, system, prompt, min(remaining, timeout), **kwargs)
        return guarded


def preview_checkpoint(plan, redact):
    """Persist only normalized CSS mappings. Never replay actions or page contents."""
    if not isinstance(plan, dict) or not isinstance(plan.get("fields"), list):
        return None
    fields = []
    for f in plan["fields"][:12]:
        if not isinstance(f, dict):
            return None
        item = {key: f.get(key, "") for key in ("name", "selector", "extractType")}
        if item["extractType"] not in ("href", "text") or not item["selector"]:
            return None
        for key in ("required", "optional"):
            if isinstance(f.get(key), bool):
                item[key] = f[key]
        fields.append(item)
    result = {key: plan.get(key, "") for key in ("itemSelector", "nextSelector")}
    if not fields or not result["itemSelector"]:
        return None
    strings = [*result.values(), *(f[k] for f in fields for k in ("name", "selector"))]
    for value in strings:
        if not isinstance(value, str) or len(value) > 240 or redact(value) != value:
            return None
        if any(marker in value for marker in ("=", "://", "\n", "\r", "\x00")):
            return None
    return {**result, "fields": fields}


class RunProgress:
    """Drive bounded retries and record only the last recoverable read-only step."""

    def __init__(self, cfg, bridge):
        from ai_agent_journal import AgentJournal
        self.bridge = bridge
        self.budget = RunBudget(cfg)
        self.run = cfg.get("runId") or ""
        self.session = cfg.get("chatSessionId") or ""
        self.preview = cfg.get("conversationPreview") is True
        self.journal = None
        if (cfg.get("journalPath") and self.preview and cfg.get("targetUrl") and not cfg.get("sampleHtml")
                and re.fullmatch(r"ai_[a-zA-Z0-9_]{1,64}", str(self.run))
                and re.fullmatch(r"ais_[a-zA-Z0-9_]{1,100}", str(self.session))):
            self.journal = AgentJournal(cfg["journalPath"])
        self.phase = "started"
        self.round = 0
        self.reuse = ""
        self.key = None
        self.failures = []
        self.last_saved = None
        self.verified_columns = {}
        self.scope = None

    def record(self, phase, checkpoint=None):
        self.phase = phase
        if self.journal is None:
            return
        stats = dict(round=self.round, calls=self.budget.calls, tokens=self.bridge.total_tokens,
                     elapsedMs=self.bridge.elapsed_ms())
        if phase in ("plan", "verify", "compile", "repair", "resume", "memory"):
            # These local steps are replayed on fresh HTML. Persist at the
            # provider boundary, after a new candidate and on termination.
            return
        if not self.journal.save(self.run, self.session, phase, stats, checkpoint):
            # Don't stack lock waits on the critical path. Event recovery still works.
            self.journal = None

    def candidate(self, cfg, final_url, redact):
        from ai_agent_memory import memory_key, reusable_plan
        if not self.preview:
            return None
        prior = cfg.get("resumeRunId")
        explicit = cfg.get("previewCheckpoint")
        if self.journal is not None:
            self.key = None if prior else memory_key(cfg, final_url)
            if prior and prior != self.run:
                row = self.journal.load(prior, self.session)
                if row:
                    if row["phase"] in ("stopped", "completed", "blocked"):
                        return None
                    explicit = row.get("checkpoint") or explicit
        saved = preview_checkpoint(explicit, redact)
        if saved:
            self.reuse = "resume"
            return saved
        if self.journal is not None and self.key:
            plan = self.journal.recall(self.key)
            if plan:
                saved = reusable_plan(self.key, plan, redact)
                if saved:
                    self.reuse = "memory"
                    return saved
                self.journal.forget(self.key)
        return None

    def save_candidate(self, plan, redact):
        saved = preview_checkpoint(plan, redact)
        if not saved or self.last_saved == saved:
            return
        self.last_saved = saved
        self.record("candidate", saved)

    def retain_columns(self, plan, stats, expected):
        """Keep complete columns within this observation, never across different list scopes."""
        scope = plan.get("itemSelector")
        if not self.preview or not scope:
            return
        if self.scope != scope:
            self.scope = scope
            self.verified_columns.clear()
        complete = {s["name"] for s in stats if s["total"] and s["nonEmpty"] == s["total"]}
        for field in plan["fields"]:
            name = field["name"]
            if (name in complete and name in expected and not field.get("optional")
                    and field.get("required") is not False and (not expected[name] or field.get("required"))):
                self.verified_columns[name] = field

    def merge_columns(self, plan, expected):
        if not expected or not self.verified_columns or self.scope != plan.get("itemSelector"):
            return plan
        fields = plan["fields"]
        supplied = {f["name"]: f for f in fields}
        if not supplied or len(supplied) != len(fields) or not set(supplied) <= set(expected):
            return plan
        missing = set(expected) - supplied.keys()
        if not missing or not missing <= self.verified_columns.keys():
            return plan
        # Only fill omissions. The caller still verifies every column against the current page.
        return {**plan, "fields": [(supplied.get(k) or self.verified_columns[k]) for k in expected]}

    def verified(self, plan, redact):
        from ai_agent_memory import reusable_plan
        if self.key and not self.reuse and self.journal is not None and not self.bridge.stop_requested():
            safe = reusable_plan(self.key, plan, redact)
            if safe:
                self.journal.remember(self.key, safe)

    def stale(self):
        if self.reuse == "memory" and self.journal is not None:
            self.journal.forget(self.key)
        self.reuse = ""

    def finish(self, result):
        status = result.get("status")
        phase = {"completed": "completed", "stopped": "stopped", "paused_needs_human": "blocked",
                 "blocked_write_action": "blocked"}.get(status, "failed")
        self.record(phase)
        result["execution"] = {"phase": phase, "round": self.round, "providerAttempts": self.budget.calls,
                               "reused": self.reuse or None}
        return result
