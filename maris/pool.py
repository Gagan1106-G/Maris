"""A thread pool that finishes politely.

Two shutdowns are handled here. When the server stops (Ctrl+C, a reload) the interpreter
starts tearing down, and a worker thread still reading a file would fail with "cannot
schedule new futures after interpreter shutdown". And when the student stops a long ingest
from the terminal (Ctrl+C), the pages still being read should be let go, not raise.

Either way, what was finished is returned: a half-read file is better than a traceback, and
reading it again next time costs nothing (the model replies are cached).
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from typing import Callable, Iterable

_shutting_down = False


def shutting_down() -> bool:
    return _shutting_down


def mark_shutdown() -> None:
    global _shutting_down
    _shutting_down = True


class Interrupted(RuntimeError):
    """The student stopped the work (Ctrl+C); what was read so far is kept."""


def map_pool(workers: int, fn: Callable, items: Iterable, progress: Callable[[int, int], None] | None = None) -> list:
    """Run `fn` over `items` in `workers` threads and return the results (in order).

    `progress(done, total)` is called as each result arrives, so a long read can say it is
    moving. During a shutdown the items not yet started are skipped, and a Ctrl+C stops the
    wait: the running reads are left to finish on their own and their results are dropped.
    """
    items = list(items)
    if _shutting_down:
        return []
    with ThreadPoolExecutor(max_workers=workers) as pool:
        out = []
        futures = []
        try:
            for item in items:
                if _shutting_down:
                    break
                try:
                    futures.append(pool.submit(fn, item))
                except RuntimeError as error:
                    if "interpreter shutdown" in str(error):
                        mark_shutdown()
                        break
                    raise
            for done, future in enumerate(futures, 1):
                try:
                    out.append(future.result())
                    if progress:
                        progress(done, len(futures))
                except RuntimeError as error:
                    if "interpreter shutdown" in str(error):
                        mark_shutdown()
                        break
                    raise
        except KeyboardInterrupt:
            mark_shutdown()
            for future in futures:
                future.cancel()             # the ones not started are dropped at once
            raise Interrupted("stopped by the student; what was read is kept") from None
        return out
