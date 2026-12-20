"""The thread pool that finishes politely when the server shuts down mid-ingest."""
from concurrent.futures import ThreadPoolExecutor

from maris import pool


def test_results_come_back_in_order():
    assert pool.map_pool(3, lambda x: x * 2, [1, 2, 3, 4]) == [2, 4, 6, 8]


def test_a_shutdown_error_stops_cleanly_and_is_remembered(monkeypatch):
    pool._shutting_down = False
    executor = ThreadPoolExecutor(max_workers=2)
    executor.shutdown(wait=True)          # what the interpreter does during teardown

    def submit_after_shutdown(*args, **kwargs):
        raise RuntimeError("cannot schedule new futures after interpreter shutdown")

    executor.submit = submit_after_shutdown

    class FakeContext:
        def __enter__(self):
            return executor

        def __exit__(self, *exc):
            return False

    monkeypatch.setattr(pool, "ThreadPoolExecutor", lambda max_workers: FakeContext())
    assert pool.map_pool(2, lambda x: x, [1, 2, 3]) == []
    assert pool.shutting_down()
    assert pool.map_pool(2, lambda x: x, [4]) == []     # later work is skipped at once
    pool._shutting_down = False                        # leave the module as it was for other tests


class _StopsOnce:
    """A pool whose first result() is a Ctrl+C, as when the student stops the command."""

    def __init__(self, *args, **kwargs):
        self.stopped = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def submit(self, fn, item):
        outer = self

        class Future:
            def result(self):
                if not outer.stopped:
                    outer.stopped.append(item)
                    raise KeyboardInterrupt
                return fn(item)

            def cancel(self):
                outer.stopped.append(("cancelled", item))

        return Future()


def test_ctrl_c_stops_with_what_was_read_and_is_remembered(monkeypatch):
    pool._shutting_down = False
    fake = _StopsOnce()
    monkeypatch.setattr(pool, "ThreadPoolExecutor", lambda max_workers: fake)
    try:
        pool.map_pool(2, lambda x: x, [1, 2, 3])
    except pool.Interrupted:
        pass
    else:
        raise AssertionError("a Ctrl+C should stop the work as Interrupted")
    assert pool.shutting_down()
    assert ("cancelled", 3) in fake.stopped       # what had not started is dropped
    pool._shutting_down = False
