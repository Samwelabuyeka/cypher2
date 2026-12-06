"""Canonical transaction encoding with strict input validation."""
from __future__ import annotations
import json
from typing import Any


def _validate(value: Any, path: str = "$") -> None:
    if value is None or isinstance(value, (str, bool, int)):
        if isinstance(value, int) and not isinstance(value, bool) and abs(value) > 2**63 - 1:
            raise ValueError(f"integer out of supported range at {path}")
        return
    if isinstance(value, float):
        raise TypeError(f"floating-point values are forbidden in canonical data at {path}")
    if isinstance(value, list):
        for i, item in enumerate(value):
            _validate(item, f"{path}[{i}]")
        return
    if isinstance(value, dict):
        if not all(isinstance(k, str) for k in value):
            raise TypeError(f"object keys must be strings at {path}")
        for k, v in value.items():
            _validate(v, f"{path}.{k}")
        return
    raise TypeError(f"unsupported value {type(value).__name__} at {path}")


def canonical_json(value: Any) -> bytes:
    _validate(value)
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
