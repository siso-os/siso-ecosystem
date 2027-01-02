# SPDX-License-Identifier: MIT
# schemathesis-diff-hook: zero-PII v2-vs-v3 differential checks, loaded with SCHEMATHESIS_HOOKS=<this file>.
# Every GENERATED GET case (no recorded traffic, no customer data) is replayed at SHADOW_URL; one check per difference
# kind, each naming only the first differing JSON path and the value TYPES there (never the values themselves).
import collections, json, os, threading, schemathesis
SHADOW = os.environ["SHADOW_URL"]

def body(r):
    try: return json.loads(r.content or b"null")
    except ValueError: return {"$bytes": len(r.content)}

def first_diff(a, b, p="$", types=False):
    if type(a) is not type(b): return f"{p} {type(a).__name__} vs {type(b).__name__}"
    if isinstance(a, dict):
        for k in sorted(set(a) | set(b)):
            if k not in a or k not in b: return f"{p}.{k} {'missing in v2' if k not in a else 'missing in v3'}"
            d = first_diff(a[k], b[k], f"{p}.{k}", types)
            if d: return d
    elif isinstance(a, list):
        if len(a) != len(b) and not types: return f"{p} length {len(a)} vs {len(b)}"
        for i, (x, y) in enumerate(zip(a, b)):
            d = first_diff(x, y, f"{p}[{i}]", types)
            if d: return d
    elif a != b and not types: return f"{p} value differs ({type(a).__name__})"
    return None

_SHADOW_CACHE = collections.OrderedDict()
_SHADOW_LOCK = threading.Lock()

def shadow(case, response):
    if case.method.upper() != "GET": return None  # never replay a write at the candidate
    key = id(response)
    with _SHADOW_LOCK:
        cached = _SHADOW_CACHE.get(key)
        if cached is not None and cached[0] is response:
            return cached[1], cached[2]
    pair = (case.call(base_url=SHADOW, timeout=10), body(response))
    with _SHADOW_LOCK:
        _SHADOW_CACHE[key] = (response, pair[0], pair[1])
        while len(_SHADOW_CACHE) > 32:
            _SHADOW_CACHE.popitem(last=False)
    return pair

@schemathesis.check
def parity_status(ctx, response, case):
    s = shadow(case, response)
    if s and s[0].status_code != response.status_code: raise AssertionError(f"status v2 {response.status_code} vs v3 {s[0].status_code}")

@schemathesis.check
def parity_shape(ctx, response, case):
    s = shadow(case, response)
    d = s and s[0].status_code == response.status_code and first_diff(s[1], body(s[0]), types=True)
    if d: raise AssertionError(f"shape {d}")

@schemathesis.check
def parity_value(ctx, response, case):
    s = shadow(case, response)
    d = s and s[0].status_code == response.status_code and first_diff(s[1], body(s[0]))
    if d: raise AssertionError(f"value {d}")
