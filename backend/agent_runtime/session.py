"""Single-writer POSIX JSONL session. No model/tool execution lives here.

The parent directory must already exist and be trusted. All writers must use
this API; replacing/unlinking a live log externally breaks the lock contract.
"""
from __future__ import annotations

import fcntl
import os
from pathlib import Path
import stat
import threading
from contextlib import contextmanager
from contextvars import ContextVar

from uuid import uuid4

from .contracts import EventIndex, JOURNAL_HEADER, JournalHeader, SessionEvent, decode, encode

_TURN_OWNER = ContextVar("journal_turn_owner", default=None)


class JournalError(RuntimeError):
    pass


class SessionBusy(JournalError):
    pass


class CorruptJournal(JournalError):
    pass


class TornTail(JournalError):
    pass


def _write_all(fd: int, data: bytes) -> None:
    remaining = memoryview(data)
    while remaining:
        written = os.write(fd, remaining)
        if written <= 0:
            raise OSError("Write made no progress")
        remaining = remaining[written:]


def _sync_directory(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class Session:
    def __init__(self):
        raise TypeError("Use Session.create() or Session.open()")

    @classmethod
    def _handle(cls, path: Path, create: bool) -> Session:
        obj = object.__new__(cls)
        obj.path = Path(path)
        obj._mutex = threading.RLock()
        obj._closed = False
        obj._failed = False
        obj._executing = False
        obj._turn_owner = None
        obj._pid = os.getpid()
        obj._events = []
        obj._index = EventIndex()
        obj._durable_count = 0
        obj._tail = b""
        obj._valid_bytes = 0
        flags = os.O_RDWR | os.O_NOFOLLOW | os.O_APPEND
        if create:
            flags |= os.O_CREAT | os.O_EXCL
        obj._fd = os.open(obj.path, flags, 0o600)
        try:
            if not stat.S_ISREG(os.fstat(obj._fd).st_mode):
                raise JournalError("Journal must be a regular file")
            try:
                fcntl.flock(obj._fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise SessionBusy("Session has another writer") from exc
        except BaseException:
            os.close(obj._fd)
            raise
        return obj

    @classmethod
    def create(cls, path: Path, header: JournalHeader) -> Session:
        obj = cls._handle(path, True)
        try:
            obj._header = JOURNAL_HEADER.validate_python(header.model_dump())
            raw = (encode(obj._header.model_dump()) + "\n").encode()
            _write_all(obj._fd, raw)
            os.fsync(obj._fd)
            _sync_directory(obj.path.parent)
            obj._valid_bytes = len(raw)
            return obj
        except BaseException:
            obj.close()
            raise

    @classmethod
    def open(cls, path: Path, expected: JournalHeader) -> Session:
        obj = cls._handle(path, False)
        try:
            # Reading a duplicate descriptor preserves ownership of the inode.
            with os.fdopen(os.dup(obj._fd), "rb") as stream:
                raw = stream.readline()
                if not raw.endswith(b"\n"):
                    raise CorruptJournal("Missing complete header")
                obj._header = JOURNAL_HEADER.validate_python(decode(raw))
                if obj._header != expected:
                    raise CorruptJournal("Session identity/content version mismatch")
                obj._valid_bytes = len(raw)
                for raw in stream:
                    if not raw.endswith(b"\n"):
                        obj._tail = raw
                        break
                    event = SessionEvent.from_record(decode(raw))
                    if event.seq != len(obj._events):
                        raise CorruptJournal("Non-contiguous event sequence")
                    obj._index.accept(event)
                    obj._events.append(event)
                    obj._valid_bytes += len(raw)
            # A previous writer may have written bytes without acknowledging sync.
            os.fsync(obj._fd)
            _sync_directory(obj.path.parent)
            obj._durable_count = len(obj._events)
            return obj
        except BaseException as exc:
            obj.close()
            if isinstance(exc, (ValueError, TypeError, KeyError)):
                raise CorruptJournal(f"Invalid journal record: {exc}") from exc
            raise

    @property
    def header(self) -> JournalHeader:
        return self._header

    @property
    def events(self) -> tuple[SessionEvent, ...]:
        with self._mutex:
            return tuple(self._events)

    @property
    def durable_count(self) -> int:
        return self._durable_count

    @property
    def tail_offset(self) -> int | None:
        return self._valid_bytes if self._tail else None

    def _ownership(self):
        if self._turn_owner is not None and _TURN_OWNER.get() is not self._turn_owner:
            raise SessionBusy("Session has an active turn owner")

    def _writable(self, *, allow_tail=False) -> None:
        self._ownership()
        if self._closed or self._failed or self._pid != os.getpid():
            raise JournalError("Closed, failed, or inherited writer; reopen in this process")
        if self._tail and not allow_tail:
            raise TornTail(f"Repair required at byte {self._valid_bytes}")

    def append(self, kind: str, data: dict) -> SessionEvent:
        with self._mutex:
            self._writable()
            event = SessionEvent.build(len(self._events), kind, data)
            self._index.accept(event)
            self._events.append(event)
            return event

    def flush(self) -> None:
        """Durability barrier. Failure poisons this handle; never retry it."""
        with self._mutex:
            self._writable()
            batch = self._events[self._durable_count:]
            if not batch:
                return
            raw = b"".join(event.line() for event in batch)
            try:
                _write_all(self._fd, raw)
                os.fsync(self._fd)
            except BaseException:
                self._failed = True
                raise
            self._durable_count = len(self._events)
            self._valid_bytes += len(raw)

    def repair_tail(self) -> Path | None:
        """Explicitly quarantine incomplete bytes before truncating the log."""
        with self._mutex:
            self._writable(allow_tail=True)
            if not self._tail:
                return None
            quarantine = self.path.with_name(self.path.name + f".tail-{uuid4().hex}")
            try:
                fd = os.open(quarantine, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                try:
                    _write_all(fd, self._tail)
                    os.fsync(fd)
                finally:
                    os.close(fd)
                _sync_directory(self.path.parent)
                os.ftruncate(self._fd, self._valid_bytes)
                os.fsync(self._fd)
            except BaseException:
                self._failed = True
                raise
            self._tail = b""
            return quarantine

    def recover(self) -> tuple[SessionEvent, ...]:
        """Settle interrupted calls, with no active executor. Never execute tools."""
        with self._mutex:
            if self._executing:
                raise SessionBusy("Cannot recover while tools are executing")
            self.flush()
            if self._index.turns.active is not None and self._index.turns.turns[self._index.turns.active]["waiting"] is not None:
                return ()  # An intentional wait is not an interrupted dispatch.
            recovered = []
            for cid in tuple(self._index.pending):
                outcome = ("TOOL_OUTCOME_UNKNOWN" if cid in self._index.started
                           else "TOOL_NOT_STARTED")
                recovered.append(self.append("tool/result", {
                    "call_id": cid, "outcome": outcome,
                    "content": "Recovery observation; no tool was executed by recovery.",
                }))
            self.flush()
            return tuple(recovered)

    @contextmanager
    def turn_execution(self):
        with self._mutex:
            self._writable()
            if self._turn_owner is not None or self._executing:
                raise SessionBusy("Session already running")
            self._turn_owner = object()
            token = _TURN_OWNER.set(self._turn_owner)
        try:
            yield
        finally:
            with self._mutex:
                self._turn_owner = None
                _TURN_OWNER.reset(token)

    @contextmanager
    def execution(self):
        """Exclusive in-process executor lease, separate from the file writer lock."""
        with self._mutex:
            self._writable()
            if self._executing:
                raise SessionBusy("Session already has an executor")
            self._executing = True
        try:
            yield
        finally:
            with self._mutex:
                self._executing = False

    def results_in_declaration_order(self) -> tuple[SessionEvent, ...]:
        with self._mutex:
            return tuple(self._index.results[cid] for cid in self._index.declared
                         if cid in self._index.results)

    def close(self) -> None:
        """Release handle WITHOUT committing pending events. Flush explicitly."""
        with self._mutex:
            self._ownership()
            if self._turn_owner is not None:
                raise SessionBusy("Finish the turn before closing")
            if self._executing:
                raise SessionBusy("Cancel and await the executor before closing")
            if not self._closed:
                self._closed = True
                os.close(self._fd)

    def __enter__(self) -> Session:
        return self

    def __exit__(self, *_):
        self.close()
