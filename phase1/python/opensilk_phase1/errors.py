"""Typed errors for the isolated OpenSilk Phase 1 module."""


class Phase1Error(Exception):
    """Base error for Phase 1 local ordinary-HTTP collection."""


class ValidationError(Phase1Error):
    """Invalid plan, URL, rule, or control input."""


class PolicyError(ValidationError):
    """Invalid quota/acceleration policy combination."""


class PlanFreezeMismatch(Phase1Error):
    """A run_id was reused with a different frozen flow version or input plan."""


class InvalidStateError(Phase1Error):
    """A control action is not valid for the current run state."""


class LedgerError(Phase1Error):
    """Base error for local ledger operations."""


class LedgerReadError(LedgerError):
    """SQLite read failed."""


class LedgerWriteError(LedgerError):
    """SQLite write failed; dispatch must stop and report explicitly."""


class RunNotFound(LedgerError):
    """Unknown run_id."""


class SimulatedCrash(Phase1Error):
    """Test-only crash hook; never raised in normal execution."""