"""Immutable, checksummed transactions replicated to two reserved filesystems.

Only the coordinator writes a Store (including its child training process).
An interrupted transaction can be completed from either verified replica.
"""

import contextlib
import fcntl
import json
import os
import shutil
import tempfile
import threading
import time
import uuid
from pathlib import Path

from runtime import digest, read


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def mkdir(path):
    path = Path(path)
    if not path.exists():
        mkdir(path.parent)
        path.mkdir(exist_ok=True)
        sync_directory(path.parent)


def atomic_json(path, value):
    path = Path(path)
    mkdir(path.parent)
    fd, name = tempfile.mkstemp(prefix=".pending-", dir=path.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(value, stream, sort_keys=True, allow_nan=False)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        sync_directory(path.parent)
    finally:
        Path(name).unlink(missing_ok=True)


def file_manifest(path):
    result = {}
    for item in sorted(Path(path).rglob("*")):
        require(not item.is_symlink(), "transaction contains symlink: " + str(item))
        if item.is_file() and item.name != "COMMIT.json":
            result[str(item.relative_to(path))] = digest(item)
    return result


def seal(path):
    files = file_manifest(path)
    require(bool(files), "empty transaction")
    for name in files:
        with (path / name).open("rb") as stream:
            os.fsync(stream.fileno())
    for directory in sorted((p for p in path.rglob("*") if p.is_dir()), reverse=True):
        sync_directory(directory)
    atomic_json(path / "COMMIT.json", {"version": 1, "files": files})
    sync_directory(path)


def verify(path):
    try:
        record = read(path / "COMMIT.json")
        require(record.get("version") == 1, "unsupported transaction")
        require(record["files"] == file_manifest(path), "transaction checksum mismatch")
        require(bool(record["files"]), "empty transaction")
        return record
    except (OSError, ValueError, KeyError, TypeError):
        return None


class Store:
    def __init__(self, roots):
        self.roots = tuple(Path(p).resolve() for p in roots)
        require(
            len(self.roots) == 2 and self.roots[0] != self.roots[1],
            "two distinct replicas required",
        )
        self.mutex = threading.RLock()

    def paths(self, key):
        key = Path(key)
        require(
            not key.is_absolute()
            and key.parts
            and all(not part.startswith(".") for part in key.parts),
            "invalid transaction key",
        )
        return [root / "state" / key for root in self.roots]

    def available(self):
        for root in self.roots:
            require(
                (root / "VOLUME.json").is_file(), "replica unavailable: " + str(root)
            )

    @contextlib.contextmanager
    def lock(self):
        self.available()
        with contextlib.ExitStack() as stack:
            for root in sorted(self.roots):
                stream = stack.enter_context((root / "execution.lock").open("a"))
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            # Staging is never acknowledged state. Reclaim it before a retry can
            # allocate another complete bundle; retain every committed/damaged copy.
            for root in self.roots:
                for directory, dirs, files in os.walk(root / "state"):
                    path = Path(directory)
                    if "COMMIT.json" in files or path.name.startswith(".damaged-"):
                        dirs.clear()
                        continue
                    for name in [*dirs, *files]:
                        if not name.startswith(".pending-"):
                            continue
                        item = path / name
                        if item.is_dir() and not item.is_symlink():
                            shutil.rmtree(item)
                        else:
                            item.unlink()
                        if name in dirs:
                            dirs.remove(name)
                        sync_directory(path)
            yield

    def get(self, key):
        paths = self.paths(key)
        records = [verify(p) for p in paths]
        good = [i for i, record in enumerate(records) if record is not None]
        if not good:
            require(
                not any(p.exists() for p in paths), "all replicas corrupt: " + str(key)
            )
            return None
        require(
            all(records[i] == records[good[0]] for i in good),
            "replicas disagree: " + str(key),
        )
        return paths[good[0]]

    def keys(self, prefix):
        return sorted(
            {
                str(p.parent.relative_to(root / "state"))
                for root in self.roots
                for p in (root / "state" / prefix).glob("*/COMMIT.json")
            }
        )

    def repair(self, key):
        """Restore an existing transaction; retain damaged bytes as evidence."""
        with self.mutex:
            self.available()
            source = self.get(key)
            if source is None:
                return None
            wanted = verify(source)
            for destination in self.paths(key):
                if verify(destination) == wanted:
                    continue
                mkdir(destination.parent)
                pending = destination.parent / (".pending-" + uuid.uuid4().hex)
                shutil.copytree(source, pending)
                seal(pending)
                require(verify(pending) == wanted, "replica copy mismatch")
                if destination.exists():
                    destination.rename(
                        destination.with_name(".damaged-" + uuid.uuid4().hex)
                    )
                    sync_directory(destination.parent)
                pending.rename(destination)
                sync_directory(destination.parent)
            return self.paths(key)[0]

    def commit(self, key, writer, fault=lambda point: None):
        with self.mutex:
            self.available()
            existing = self.repair(key)
            if existing is not None:
                return existing
            destination = self.paths(key)[0]
            mkdir(destination.parent)
            pending = destination.parent / (".pending-" + uuid.uuid4().hex)
            pending.mkdir()
            fault("before_write")
            writer(pending)
            fault("after_write")
            seal(pending)
            fault("after_seal")
            pending.rename(destination)
            sync_directory(destination.parent)
            fault("after_primary")
            result = self.repair(key)
            fault("after_replica")
            return result

    def json(self, key, value):
        with self.mutex:
            old = self.get(key)
            if old is not None:
                require(
                    read(old / "value.json") == value,
                    "immutable value changed: " + str(key),
                )
            return self.commit(key, lambda p: atomic_json(p / "value.json", value))


class Budget:
    """Charge time BEFORE spending it, so crashes cannot reset the allowance.

    ponytail: prepaid minute slices overcount at most one minute per stop;
    introduce verified downtime reconciliation only if this margin matters.
    """

    def __init__(self, store, phase, seconds, quantum=60):
        self.store, self.prefix = store, "budget/" + phase
        self.limit, self.quantum = seconds, quantum
        self.until = 0.0
        self.charged = None
        self.sequence = None

    def spent(self):
        return sum(
            read(self.store.get(k) / "value.json")["seconds"]
            for k in self.store.keys(self.prefix)
        )

    def tick(self):
        if time.monotonic() < self.until:
            return
        if self.charged is None:
            self.charged = self.spent()
            self.sequence = len(self.store.keys(self.prefix))
        charge = min(self.quantum, self.limit - self.charged)
        if charge <= 0:
            raise TimeoutError("cumulative active-time budget exhausted")
        self.store.json(
            f"{self.prefix}/{self.sequence:08d}", {"seconds": charge, "at": time.time()}
        )
        self.sequence += 1
        self.charged += charge
        self.until = time.monotonic() + charge


def capture_training(model, optimizer, step, order, losses):
    import random
    import sys

    import torch

    value = {
        "step": step,
        "order": order,
        "losses": losses,
        "adapter": {
            n: p.detach().cpu().clone()
            for n, p in model.named_parameters()
            if p.requires_grad
        },
        "optimizer": optimizer.state_dict(),
        "python_rng": random.getstate(),
        "cpu_rng": torch.get_rng_state(),
    }
    if any(p.device.type == "xpu" for p in model.parameters()):
        value["xpu_rng"] = torch.xpu.get_rng_state_all()
    if "numpy" in sys.modules:
        state = sys.modules["numpy"].random.get_state()
        value["numpy_rng"] = [state[0], state[1].tolist(), *state[2:]]
    return value


def restore_training(model, optimizer, state, order):
    import random

    import torch

    require(state["order"] == order, "training order drift")
    require(0 <= state["step"] <= len(order), "invalid training cursor")
    params = {n: p for n, p in model.named_parameters() if p.requires_grad}
    require(params.keys() == state["adapter"].keys(), "adapter parameter drift")
    with torch.no_grad():
        for name, param in params.items():
            source = state["adapter"][name]
            require(
                param.shape == source.shape and param.dtype == source.dtype,
                "adapter shape/dtype drift",
            )
            param.copy_(source)
    optimizer.load_state_dict(state["optimizer"])
    random.setstate(state["python_rng"])
    torch.set_rng_state(state["cpu_rng"].cpu())
    if "xpu_rng" in state:
        torch.xpu.set_rng_state_all([s.cpu() for s in state["xpu_rng"]])
    if "numpy_rng" in state:
        import numpy as np

        rng = state["numpy_rng"]
        np.random.set_state((rng[0], np.asarray(rng[1], dtype=np.uint32), *rng[2:]))
    return state["step"], list(state["losses"])
