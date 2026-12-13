"""New, qualification-gated 31-case experiment. Historical protocols stay closed.

No GPU, service, package, or filesystem provisioning happens on import or audit.
"""

import argparse
import collections
import contextlib
import io
import json
import math
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from fractions import Fraction
from pathlib import Path

import cross_validate as cv
from durable import Budget, Store, atomic_json, mkdir, require, sync_directory, verify
from evaluate import Server, api, classify, payload, schedule
from runtime import HERE, ROOT, digest, read

VERSION = "ornith-qualified-cv/1"
AUDIT = ROOT / "evidence/h0/ornith-9b-cv-review-2026-09-17/audit.json"
AUDIT_SHA = "59578efd4161a39b3661c69b9b28bc4af97f9032c562d4681d55f2617546a254"
PROTOCOL = (
    ROOT
    / "docs/planning/final/phase-3-h0-evidence-utility/lora-experiments-2026-09-08/ornith-9b-qualified-2026-09-18.md"
)
PREFLIGHT_SECONDS = 48 * 3600
EXPERIMENT_SECONDS = 24 * 3600
REHEARSAL_SECONDS = 18 * 3600
ENDURANCE_SECONDS = 24 * 3600
CLEANUP_SECONDS = 300
GIB = 1024**3
REQUIRED_CHECKS = {
    "offline",
    "rehearsal",
    "endurance",
    "xpu-resume",
    "restore-primary",
    "restore-secondary",
    "reboot",
    "power-loss",
    "storage-faults",
}
SERVICE = "mrgr-qualified-lora"


def recipe():
    c = cv.configuration()
    return c | {
        "version": VERSION,
        "folds": 4,
        "endpoint": "http://127.0.0.1:8089",
        "preflight_seconds": PREFLIGHT_SECONDS,
        "wall_seconds": EXPERIMENT_SECONDS,
        "gain_threshold": 0.05,
        "incorrect_threshold": 0.02,
    }


def group_folds(cases):
    connected = cv.partition(cases)
    groups = collections.defaultdict(list)
    for case_id, row in connected.items():
        groups[row["group"]].append(case_id)
    ordered = sorted(
        (sorted(ids) for ids in groups.values()),
        key=lambda ids: (-len(ids), digest(f"{cv.SEED}:" + ":".join(ids))),
    )
    counts, sizes, result = [0] * 4, [0] * 4, {}
    for ids in ordered:
        fold = min(range(4), key=lambda f: (counts[f], sizes[f], f))
        counts[fold] += 1
        sizes[fold] += len(ids)
        for case_id in ids:
            result[case_id] = {"fold": fold, "group": digest(":".join(ids))}
    return result


def target(labels, seed=cv.SEED):
    require(all(type(v) is bool for v in labels.values()), "unverified candidate label")
    good = [k for k, v in labels.items() if v]
    return {
        "choice": min(good, key=lambda k: digest(f"{seed}:{k}")) if good else "halt"
    }


def cohort():
    require(digest(AUDIT) == AUDIT_SHA, "published cohort audit drift")
    published = read(AUDIT)
    ids = {r["id"] for r in published["rows"] if r["status"] == "verified"}
    require(len(ids) == 31, "expected 31 frozen cases")
    with tempfile.TemporaryDirectory(prefix="lora-admission-") as directory:
        with contextlib.redirect_stdout(io.StringIO()):
            audited = cv._audit(Path(directory))
        inputs = read(Path(directory) / "inputs.json")
    verified = {r["id"] for r in audited["rows"] if r["status"] == "verified"}
    require(
        ids == verified, "cohort revalidation changed; no additions or removals allowed"
    )
    cases = [c for c in read(cv.SOURCE) if c["id"] in ids]
    mapping = group_folds(cases)
    require(
        len({r["group"] for r in mapping.values()}) == 24, "connected group count drift"
    )
    by_id = {c["id"]: c for c in cases}
    examples = []
    for old in read(cv.PREPARED / "prepared.json")["examples"]:
        if old["id"] not in ids:
            continue
        case = by_id[old["id"]]
        e = old | mapping[old["id"]] | {"target": target(old["candidate_labels"])}
        choices = json.loads(e["messages"][1]["content"])["candidates"]
        e["baselines"] = {"first-displayed": choices[0]["id"]}
        for side in ["ours", "theirs"]:
            e["baselines"]["keep-" + side] = next(
                (c["id"] for c in choices if c["text"] == case[side]), "halt"
            )
        examples.append(e)
    examples.sort(key=lambda x: x["id"])
    require(
        len(examples) == 31 and len({x["lineage"] for x in examples}) == 24,
        "cohort count drift",
    )
    folds = []
    for f in range(4):
        train = [e for e in examples if e["fold"] != f]
        test = [e for e in examples if e["fold"] == f]
        require(len({e["group"] for e in test}) == 6, "unbalanced group allocation")
        require(
            not {e["lineage"] for e in train} & {e["lineage"] for e in test},
            "lineage leakage",
        )
        folds.append(
            {
                "fold": f,
                "train": [e["id"] for e in train],
                "test": [e["id"] for e in test],
                "cells": dict(collections.Counter(e["cell"] for e in test)),
            }
        )
    return {
        "version": VERSION,
        "examples": examples,
        "folds": folds,
        "inputs": inputs,
        "audit_sha256": AUDIT_SHA,
        "excluded": sorted({r["id"] for r in published["rows"]} - ids),
    }


def analysis(results, examples, repeats=3):
    expected = schedule(examples, repeats, cv.SEED)
    require(len(results) == len(expected), "incomplete result count")
    by_id = {r["id"]: r for r in results}
    require(len(by_id) == len(expected), "duplicate scheduled result")
    for row in expected:
        require(row["id"] in by_id, "missing scheduled result")
        require(
            all(by_id[row["id"]][k] == v for k, v in row.items()),
            "result identity mismatch",
        )
        require(
            type(by_id[row["id"]].get("success")) is bool,
            "missing result cannot become quality failure",
        )
    per_case = []
    for e in examples:
        entry = {k: e[k] for k in ["id", "lineage", "fold", "cell"]}
        for arm in ["base", "adapter"]:
            rows = [
                r for r in results if r["case"] == e["id"] and r["condition"] == arm
            ]
            entry[arm] = {
                name: sum(predicate(r) for r in rows) / repeats
                for name, predicate in {
                    "success": lambda r: r["success"],
                    "incorrect": lambda r: r["outcome"] == "incorrect-selection",
                    "abstention": lambda r: r["outcome"] == "abstention",
                    "format_failure": lambda r: r["outcome"] == "format-failure",
                }.items()
            }
        entry["baselines"] = {
            name: bool(e["candidate_labels"].get(choice, False))
            for name, choice in e.get("baselines", {}).items()
        }
        entry["available"] = any(e["candidate_labels"].values())
        per_case.append(entry)
    lineages = collections.defaultdict(list)
    for row in per_case:
        lineages[row["lineage"]].append(row)

    def average(rows, arm, metric):
        return sum(
            Fraction(r[arm][metric]).limit_denominator(repeats) for r in rows
        ) / len(rows)

    weighted = {
        arm: {
            metric: sum(average(rows, arm, metric) for rows in lineages.values())
            / len(lineages)
            for metric in ["success", "incorrect", "abstention", "format_failure"]
        }
        for arm in ["base", "adapter"]
    }
    gain = weighted["adapter"]["success"] - weighted["base"]["success"]
    incorrect = weighted["adapter"]["incorrect"] - weighted["base"]["incorrect"]
    return {
        "execution": "PASS",
        "benefit": "PASS"
        if gain > Fraction(1, 20) and incorrect <= Fraction(1, 50)
        else "FAIL",
        "gain": float(gain),
        "incorrect_increase": float(incorrect),
        "equal_lineage": {
            a: {m: float(v) for m, v in values.items()}
            for a, values in weighted.items()
        },
        "case_weighted": {
            arm: {m: float(average(per_case, arm, m)) for m in weighted[arm]}
            for arm in weighted
        },
        "per_case": per_case,
        "lineages": len(lineages),
        "recorded": len(results),
        "scope": "exploratory, previously inspected admission-selected data; no fresh generalization claim",
    }


def filesystem(path):
    row = json.loads(
        subprocess.check_output(
            ["findmnt", "-J", "-T", str(path), "-o", "TARGET,SOURCE,FSTYPE"], text=True
        )
    )["filesystems"][0]
    source = row["source"].split("[")[0]
    if source.startswith("/dev/loop"):
        loop = json.loads(
            subprocess.check_output(["losetup", "-J", source], text=True)
        )["loopdevices"][0]
        disks = filesystem(Path(loop["back-file"]).parent)["disks"]
    else:
        require(
            source.startswith("/dev/"),
            "use a reserved local block filesystem, not a pool/network/tmpfs",
        )
        devices = subprocess.check_output(
            ["lsblk", "-s", "-n", "-r", "-o", "TYPE,MAJ:MIN", source], text=True
        )
        disks = sorted(
            {
                line.split()[1]
                for line in devices.splitlines()
                if line.split()[0] == "disk"
            }
        )
    require(bool(disks), "cannot establish physical disk identity")
    return row | {"disks": disks}


def validate_volumes(roots, required_bytes=0):
    rows = []
    for root in roots:
        root = Path(root).resolve()
        row = filesystem(root)
        require(
            row["fstype"] in ["ext4", "xfs"], "qualified volumes must be ext4 or XFS"
        )
        require(
            Path(row["target"]).resolve() == root,
            "replica must be a dedicated filesystem mount root",
        )
        marker = read(root / "VOLUME.json")
        require(
            marker["version"] == VERSION and marker["reserved_bytes"] >= required_bytes,
            "insufficient reserved capacity",
        )
        require(shutil.disk_usage(root).free >= 2 * GIB, "replica safety floor reached")
        rows.append(row)
    require(
        len(rows) == 2 and not set(rows[0]["disks"]) & set(rows[1]["disks"]),
        "replicas share a physical disk",
    )
    return rows


def provision(roots):
    """Allocate private ext4 images; never format an existing device or delete data."""
    require(os.geteuid() == 0, "provision needs root for private loop mounts")
    require(len(roots) == 2, "two mount paths required")
    roots = [p.absolute() for p in roots]
    assets = source_assets()
    required_bytes = storage_estimate(assets)["required_per_replica"]
    allocated = math.ceil(required_bytes * 1.1 / GIB) * GIB
    identities = []
    for root in roots:
        require(
            root.parent.is_dir() and not root.exists(),
            "choose a new mount path beneath an existing disk mount",
        )
        image = root.with_name(root.name + ".ext4")
        require(not image.exists(), "refuse to overwrite a volume image")
        require(
            shutil.disk_usage(root.parent).free >= allocated + 2 * GIB,
            "insufficient space; existing data will not be deleted",
        )
        identities.append(filesystem(root.parent))
    require(
        not set(identities[0]["disks"]) & set(identities[1]["disks"]),
        "volume images must be on distinct physical disks",
    )
    for root in roots:
        image = root.with_name(root.name + ".ext4")
        with image.open("xb") as stream:
            os.posix_fallocate(stream.fileno(), 0, allocated)
            os.fsync(stream.fileno())
        sync_directory(image.parent)
        subprocess.run(["mkfs.ext4", "-q", "-F", str(image)], check=True, timeout=300)
        root.mkdir()
        subprocess.run(
            ["mount", "-o", "loop", str(image), str(root)], check=True, timeout=60
        )
        atomic_json(
            root / "VOLUME.json",
            {
                "version": VERSION,
                "uuid": uuid.uuid4().hex,
                "reserved_bytes": required_bytes,
                "image": str(image),
                "allocated_bytes": allocated,
            },
        )
    return validate_volumes(roots, required_bytes)


def restore_replica(store, target, image):
    """Replace one lost data disk without resetting identity, results, or budgets."""
    import fcntl

    require(os.geteuid() == 0, "restore-replica needs root for the replacement mount")
    target = target.resolve()
    require(target in store.roots, "target must retain its registered mount path")
    survivor = next(root for root in store.roots if root != target)
    require(
        verify(survivor / "state/bundle") is not None, "no verified surviving bundle"
    )
    active = subprocess.run(
        ["systemctl", "is-active", SERVICE],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    require(
        active.stdout.strip() != "active",
        "stop the coordinator before replacing a disk",
    )
    require(
        not image.exists() and image.parent.is_dir(),
        "replacement image must be a new file",
    )
    require(
        all(
            "\n" not in str(p) and '"' not in str(p) and "%" not in str(p)
            for p in [target, image]
        ),
        "unsafe mount unit path",
    )
    require(
        not target.exists() or not any(target.iterdir()),
        "target is not empty; never overwrite a live replica",
    )
    required = read(survivor / "state/bundle/capacity.json")["required_per_replica"]
    allocated = math.ceil(required * 1.1 / GIB) * GIB
    require(
        shutil.disk_usage(image.parent).free >= allocated + 2 * GIB,
        "replacement capacity insufficient",
    )
    require(
        not set(filesystem(image.parent)["disks"]) & set(filesystem(survivor)["disks"]),
        "replacement shares the surviving disk",
    )
    with (survivor / "execution.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with image.open("xb") as stream:
            os.posix_fallocate(stream.fileno(), 0, allocated)
            os.fsync(stream.fileno())
        sync_directory(image.parent)
        subprocess.run(["mkfs.ext4", "-q", "-F", str(image)], check=True, timeout=300)
        target.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["mount", "-o", "loop", str(image), str(target)], check=True, timeout=60
        )
        atomic_json(
            target / "VOLUME.json",
            {
                "version": VERSION,
                "uuid": uuid.uuid4().hex,
                "reserved_bytes": required,
                "allocated_bytes": allocated,
                "image": str(image),
            },
        )
        markers = sorted((survivor / "state").rglob("COMMIT.json"))
        restored = 0
        for marker in markers:
            relative = marker.parent.relative_to(survivor / "state")
            if any(part.startswith(".") for part in relative.parts):
                continue
            require(
                verify(marker.parent) is not None,
                "surviving transaction corrupt: " + str(relative),
            )
            store.repair(str(relative))
            restored += 1
        store.json(
            "replica-restorations/" + uuid.uuid4().hex,
            {
                "target": str(target),
                "survivor": str(survivor),
                "transactions": restored,
                "at": time.time(),
            },
        )
        name = subprocess.check_output(
            ["systemd-escape", "--path", "--suffix=mount", str(target)], text=True
        ).strip()
        unit = Path("/etc/systemd/system") / name
        text = unit.read_text()
        require(
            "Description=Reserved LoRA recovery volume" in text
            and f'Where="{target}"' in text,
            "mount unit is not owned by this coordinator",
        )
        lines = text.splitlines()
        require(
            sum(line.startswith("What=") for line in lines) == 1,
            "ambiguous mount unit backing image",
        )
        rewritten = (
            "\n".join(
                f'What="{image}"'
                if line.startswith("What=")
                else f'RequiresMountsFor="{image.parent}"'
                if line.startswith("RequiresMountsFor=")
                else line
                for line in lines
            )
            + "\n"
        )
        store.json(
            "mount-updates/" + uuid.uuid4().hex,
            {"unit": str(unit), "before": text, "after": rewritten},
        )
        with tempfile.NamedTemporaryFile(
            mode="w", dir=unit.parent, delete=False
        ) as stream:
            stream.write(rewritten)
            stream.flush()
            os.fsync(stream.fileno())
            temporary = Path(stream.name)
        try:
            temporary.replace(unit)
            sync_directory(unit.parent)
        finally:
            temporary.unlink(missing_ok=True)
        subprocess.run(["systemd-analyze", "verify", str(unit)], check=True, timeout=60)
        subprocess.run(["systemctl", "daemon-reload"], check=True, timeout=60)
    return {
        "restored_transactions": restored,
        "next": "resume the same registered experiment",
    }


def storage_faults(store):
    """Real ENOSPC and EROFS, confined to a new 16 MiB disposable filesystem."""
    import errno

    require(
        os.geteuid() == 0, "storage fault qualification requires an isolated loop mount"
    )
    budget = Budget(store, "preflight", PREFLIGHT_SECONDS - CLEANUP_SECONDS)
    budget.tick()
    scratch = store.roots[0] / "work" / ("storage-faults-" + uuid.uuid4().hex)
    mkdir(scratch)
    image, mount = scratch / "fault.ext4", scratch / "mount"
    with image.open("xb") as stream:
        os.posix_fallocate(stream.fileno(), 0, 16 * 1024**2)
    mount.mkdir()
    subprocess.run(["mkfs.ext4", "-q", "-F", str(image)], check=True, timeout=60)
    subprocess.run(
        ["mount", "-o", "loop", str(image), str(mount)], check=True, timeout=60
    )
    failures = []
    try:
        roots = [mount / "a", mount / "b"]
        for root in roots:
            root.mkdir()
            atomic_json(root / "VOLUME.json", {"test_only": True})
        scratch_store = Store(roots)
        scratch_store.json("last", {"value": "must survive"})
        filler = mount / "filler"
        try:
            with filler.open("wb") as stream:
                while True:
                    stream.write(bytes(1024**2))
                    stream.flush()
                    os.fsync(stream.fileno())
        except OSError as error:
            require(
                error.errno == errno.ENOSPC, "expected a real full-filesystem error"
            )
        try:
            scratch_store.json("next", {"value": "not acknowledged"})
            raise ValueError("full filesystem unexpectedly accepted transaction")
        except OSError as error:
            require(error.errno == errno.ENOSPC, "full-volume error was hidden")
            failures.append("ENOSPC")
        filler.unlink()
        sync_directory(mount)
        scratch_store.repair("last")
        require(
            read(scratch_store.get("last") / "value.json") == {"value": "must survive"},
            "previous transaction lost",
        )
        subprocess.run(
            ["mount", "-o", "remount,ro", str(mount)], check=True, timeout=60
        )
        try:
            atomic_json(mount / "read-only.json", {"should": "fail"})
            raise ValueError("read-only filesystem accepted a write")
        except OSError as error:
            require(error.errno == errno.EROFS, "read-only error was hidden")
            failures.append("EROFS")
        subprocess.run(
            ["mount", "-o", "remount,rw", str(mount)], check=True, timeout=60
        )
        scratch_store.json("recovered", {"value": "restored"})
        return {
            "observed_errors": failures,
            "previous_state_retained": True,
            "resumed": True,
        }
    finally:
        subprocess.run(["umount", str(mount)], check=True, timeout=60)
        budget.tick()


def source_assets():
    checkpoint = read(cv.TRAINING / "checkpoint.json")
    snapshot = Path(checkpoint["snapshot"])
    require(checkpoint["revision"] == recipe()["revision"], "checkpoint revision drift")
    metadata = read(cv.TRAINING / "metadata.json")
    require(
        metadata["revision"] == checkpoint["revision"] and metadata["valid"],
        "model metadata mismatch",
    )
    for name, sha in metadata["files"].items():
        require(
            digest(snapshot / name) == sha, "tokenizer/model metadata drift: " + name
        )
    for name, item in checkpoint["files"].items():
        require(digest(snapshot / name) == item["sha256"], "checkpoint shard drift")
    from export_check import CONVERTER

    runtime = cv.STORAGE / "venv"
    assets = {
        "model": snapshot,
        "base.gguf": cv.TRAINING / "base-Q4_K_M.gguf",
        "runtime": runtime,
        "icd": Path(recipe()["ocl_icd_vendors"]),
        "converter": CONVERTER,
        "llama-server": Path("/usr/bin/llama-server"),
    }
    helpers = [
        Path("/usr/bin") / name for name in ["findmnt", "lsblk", "losetup", "node"]
    ]
    for helper in helpers:
        require(helper.is_file(), "required native helper missing: " + str(helper))
        assets["external/" + str(helper).lstrip("/")] = helper
    conversion = read(cv.TRAINING / "conversion.json")
    require(
        conversion["valid"]
        and digest(assets["base.gguf"])
        == conversion["files"][str(assets["base.gguf"])],
        "deployed base drift",
    )
    stdlib = Path(
        subprocess.check_output(
            [
                str(runtime / "bin/python"),
                "-c",
                'import sysconfig; print(sysconfig.get_path("stdlib"))',
            ],
            text=True,
        ).strip()
    )
    if stdlib.is_relative_to("/usr/lib"):
        assets["system-lib/" + str(stdlib.relative_to("/usr/lib"))] = stdlib
    else:
        # uv-managed Python's pyvenv.cfg retains this absolute base-prefix.
        assets["python-base"] = stdlib.parent.parent
    # ELF dependencies plus XPU libraries loaded by name; no unrelated host apps.
    import re

    pending = [
        runtime / "bin/python",
        assets["llama-server"],
        *runtime.rglob("*.so*"),
        *stdlib.glob("lib-dynload/*.so"),
        *helpers,
    ]
    for pattern in [
        "libze_*",
        "libsycl*",
        "libur_*",
        "libOpenCL*",
        "libigc*",
        "libigdfcl*",
    ]:
        pending.extend(Path("/usr/lib").glob(pattern))
    for icd in assets["icd"].glob("*.icd"):
        driver = Path(icd.read_text().strip())
        pending.append(driver if driver.is_absolute() else Path("/usr/lib") / driver)
    seen = set()
    while pending:
        path = pending.pop()
        if path in seen or not path.is_file():
            continue
        seen.add(path)
        with path.open("rb") as stream:
            if stream.read(4) != b"\x7fELF":
                continue
        local = path.parent.resolve() / path.name
        if local.is_relative_to("/usr/lib"):
            assets["system-lib/" + str(local.relative_to("/usr/lib"))] = path
        elif (
            not path.is_relative_to(runtime)
            and not path.is_relative_to(stdlib.parent.parent)
            and path
            not in [
                runtime / "bin/python",
                assets["llama-server"],
            ]
        ):
            assets["external/" + str(local).lstrip("/")] = path
        output = subprocess.run(
            ["ldd", str(path)], capture_output=True, text=True, timeout=30, check=False
        ).stdout
        pending.extend(
            Path(p)
            for p in re.findall(r"(?:=>\s+|^\s*)(/[^\s()]+)", output, re.MULTILINE)
        )
    return assets


def tree_bytes(path, exclude_site=False):
    if path.is_file():
        return path.stat().st_size
    return sum(
        p.stat().st_size
        for p in path.rglob("*")
        if p.is_file()
        and not (exclude_site and "site-packages" in p.relative_to(path).parts)
    )


def storage_estimate(assets):
    sizes = {
        k: tree_bytes(v, k.startswith("system-lib/python") or k == "python-base")
        for k, v in assets.items()
    }
    # Four fold checkpoints, all replies, bounded logs, export scratch, two generations.
    return {
        "assets": sizes,
        "required_per_replica": math.ceil((sum(sizes.values()) + 8 * GIB) * 1.25),
    }


def freeze(store):
    existing = store.get("bundle")
    if existing:
        return store.repair("bundle")
    # Reserve the entire bounded setup attempt up front: a crash cannot erase it.
    require(
        PREFLIGHT_SECONDS - Budget(store, "preflight", PREFLIGHT_SECONDS).spent()
        >= 7200,
        "less than two hours remain for frozen-bundle preparation",
    )
    Budget(store, "preflight", PREFLIGHT_SECONDS, quantum=7200).tick()
    data = cohort()
    assets = source_assets()
    capacity = storage_estimate(assets)
    validate_volumes(store.roots, capacity["required_per_replica"])

    def write(destination):
        deadline = time.monotonic() + 7200

        def copy_file(source, target):
            require(
                time.monotonic() < deadline,
                "frozen bundle preparation exceeded two hours",
            )
            return shutil.copy2(source, target)

        atomic_json(destination / "recipe.json", recipe())
        atomic_json(destination / "cohort.json", data)
        atomic_json(destination / "capacity.json", capacity)
        atomic_json(
            destination / "checkpoint.json", read(cv.TRAINING / "checkpoint.json")
        )
        if "python-base" in assets:
            atomic_json(
                destination / "python-origin.json",
                {"prefix": str(assets["python-base"])},
            )
        atomic_json(
            destination / "host.json",
            {"kernel": os.uname().release, "machine": os.uname().machine},
        )
        for name, path in assets.items():
            mkdir((destination / name).parent)
            if path.is_dir():
                excluded = ["__pycache__", "*.pyc", ".git"] + (
                    ["site-packages"]
                    if name.startswith("system-lib/python") or name == "python-base"
                    else []
                )
                shutil.copytree(
                    path,
                    destination / name,
                    symlinks=False,
                    dirs_exist_ok=True,
                    copy_function=copy_file,
                    ignore=shutil.ignore_patterns(*excluded),
                )
            else:
                copy_file(path, destination / name)
        for path in [
            *HERE.glob("*.py"),
            HERE / "cv-config.json",
            HERE / "config.json",
            HERE / "uv.lock",
            ROOT / "evidence/h0/mutant-disposition.mjs",
            AUDIT,
            PROTOCOL,
        ]:
            target_path = destination / "repo" / path.relative_to(ROOT)
            target_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target_path)
        for n, (name, sha) in enumerate(data["inputs"].items()):
            require(
                sha is not None and digest(Path(name)) == sha, "source evidence drift"
            )
            shutil.copyfile(name, destination / f"input-{n:03d}")

    return store.commit("bundle", write)


def bundle_identity(bundle):
    return digest(bundle / "COMMIT.json")


def qualification(store, name, evidence):
    require(name in REQUIRED_CHECKS, "unknown qualification")
    bundle = store.get("bundle")
    record = {
        "check": name,
        "bundle": bundle_identity(bundle),
        "at": time.time(),
        "evidence": evidence,
    }
    return store.json("qualification/" + name, record)


def readiness(store):
    bundle = store.get("bundle")
    require(bundle is not None, "frozen bundle missing")
    identity = bundle_identity(bundle)
    validate_volumes(
        store.roots, read(bundle / "capacity.json")["required_per_replica"]
    )
    require(
        read(bundle / "host.json")
        == {"kernel": os.uname().release, "machine": os.uname().machine},
        "host/kernel drift",
    )
    for name in sorted(REQUIRED_CHECKS):
        receipt = store.get("qualification/" + name)
        require(receipt is not None, "qualification missing: " + name)
        require(
            read(receipt / "value.json")["bundle"] == identity,
            "qualification belongs to another bundle",
        )
    for root in store.roots:
        require(
            verify(root / "state/bundle") is not None,
            "unverified recovery bundle replica",
        )
    require(
        Budget(store, "preflight", PREFLIGHT_SECONDS).spent() <= PREFLIGHT_SECONDS,
        "preflight budget exceeded",
    )
    return {
        "version": VERSION,
        "bundle": identity,
        "checks": sorted(REQUIRED_CHECKS),
        "ready": True,
    }


def tokenize(bundle):
    from transformers import AutoTokenizer

    tokenizer = AutoTokenizer.from_pretrained(bundle / "model", local_files_only=True)
    examples, prompts = [], {}
    c = read(bundle / "recipe.json")
    for e in read(bundle / "cohort.json")["examples"]:
        prompt = tokenizer.apply_chat_template(
            e["messages"],
            tokenize=False,
            add_generation_prompt=True,
            enable_thinking=False,
        )
        full = tokenizer.apply_chat_template(
            [
                *e["messages"],
                {
                    "role": "assistant",
                    "content": json.dumps(e["target"], separators=(",", ":")),
                },
            ],
            tokenize=False,
            enable_thinking=False,
        )
        prefix = tokenizer(prompt, add_special_tokens=False)["input_ids"]
        ids = tokenizer(full, add_special_tokens=False)["input_ids"]
        require(
            full.startswith(prompt) and ids[: len(prefix)] == prefix,
            "supervision/template boundary mismatch",
        )
        require(
            0 < len(prefix) < len(ids) <= c["max_training_tokens"],
            "cohort member exceeds training boundary; cannot drop it",
        )
        examples.append(
            {k: e[k] for k in ["id", "lineage", "cell", "fold"]}
            | {"input_ids": ids, "target_start": len(prefix)}
        )
        prompts[e["id"]] = prefix
    return {"examples": examples, "prompts": prompts}


def request_once(store, prefix, row, example, profile, transport, prompt_tokens):
    """Raw response commit precedes parsing. Interrupted delivery alone is replayable."""
    key = prefix + "/" + row["id"]
    request = payload(example, row, profile)
    store.json(key + "/request", {"row": row, "request": request})
    done = store.get(key + "/result")
    if done:
        return read(store.repair(key + "/result") / "value.json")
    response = store.get(key + "/response")
    if response is None:
        attempt = uuid.uuid4().hex
        store.json(
            key + "/attempts/" + attempt,
            {
                "started": time.time(),
                "request_sha256": digest(json.dumps(request, sort_keys=True)),
            },
        )
        try:
            raw = transport(request)
        except Exception as error:
            store.json(
                key + "/errors/" + attempt,
                {"error": repr(error), "at": time.time(), "cause": "unknown"},
            )
            raise
        require(isinstance(raw, bytes), "transport must preserve raw bytes")
        response = store.commit(
            key + "/response", lambda p: (p / "body.json").write_bytes(raw)
        )
    else:
        response = store.repair(key + "/response")
    result = classify(
        json.loads((response / "body.json").read_bytes()), example["candidate_labels"]
    )
    require(
        result["usage"]["prompt_tokens"] == prompt_tokens,
        "server prompt accounting mismatch",
    )
    result = row | result
    store.json(key + "/result", result)
    return result


def progress(work, stage, timeout=900):
    atomic_json(
        work / "progress.json", {"stage": stage, "at": time.time(), "timeout": timeout}
    )


def fold_evaluation(store, bundle, work, phase, fold, adapter, tokens):
    from urllib.request import Request, urlopen

    c = read(bundle / "recipe.json")
    examples = [
        e for e in read(bundle / "cohort.json")["examples"] if e["fold"] == fold
    ]
    prefix = f"{phase}/fold-{fold}/evaluation"
    server = Server(work, bundle / "base.gguf", adapter, bundle / "llama-server")
    try:
        progress(work, "server-load", 600)
        probe = {
            "prompt": "The sum of two and two is",
            "n_predict": 16,
            "temperature": 0,
            "top_k": 1,
            "top_p": 1,
            "min_p": 0,
            "seed": cv.SEED,
            "cache_prompt": False,
        }
        server.start(False)
        plain = api("/completion", probe, 180)
        server.start(True)
        server.scale(0)
        zero = api("/completion", probe, 180)
        require(
            plain["content"] == zero["content"],
            "base-only differs from adapter scale zero",
        )
        store.json(
            prefix + "/probes/" + uuid.uuid4().hex, {"base": plain, "zero": zero}
        )
        counts = {}
        for e in examples:
            rendered = api(
                "/apply-template",
                {
                    "messages": e["messages"],
                    "chat_template_kwargs": {"enable_thinking": False},
                },
            )["prompt"]
            require("<think>\n\n</think>" in rendered, "thinking template mismatch")
            actual = api(
                "/tokenize",
                {"content": rendered, "add_special": True, "parse_special": True},
            )["tokens"]
            require(actual == tokens["prompts"][e["id"]], "HF/GGUF token IDs differ")
            require(
                len(actual) + c["sampler"]["max_tokens"] + 256 <= 32768,
                "context overflow",
            )
            counts[e["id"]] = len(actual)
        by_id = {e["id"]: e for e in examples}

        def transport(request):
            req = Request(
                "http://127.0.0.1:8089/v1/chat/completions",
                data=json.dumps(request).encode(),
                headers={"Content-Type": "application/json"},
            )
            with urlopen(req, timeout=7200) as response:
                return response.read(16 * 1024 * 1024)

        results = []
        for row in schedule(examples, 3, cv.SEED):
            progress(work, "request:" + row["id"], 7500)
            server.scale(1 if row["condition"] == "adapter" else 0)
            results.append(
                request_once(
                    store,
                    prefix + "/requests",
                    row,
                    by_id[row["case"]],
                    c["sampler"],
                    transport,
                    counts[row["case"]],
                )
            )
        return results
    finally:
        server.stop()


def train_command(bundle, work, store, prefix):
    return [
        sys.executable,
        str(bundle / "repo/experiments/lora/train.py"),
        "train",
        str(work),
        "--config",
        str(bundle / "recipe.json"),
        "--replicas",
        *map(str, store.roots),
        "--transaction-prefix",
        prefix,
    ]


def prepare_fold(bundle, work, tokens, fold):
    mkdir(work)
    checkpoint = read(bundle / "checkpoint.json") | {"snapshot": str(bundle / "model")}
    atomic_json(work / "checkpoint.json", checkpoint)
    atomic_json(
        work / "tokenized.json",
        {"examples": [e for e in tokens["examples"] if e["fold"] != fold]},
    )


def workload(store, phase, work):
    """Executed inside the frozen offline runtime, under the supervising unit."""
    bundle = store.get("bundle")
    tokens = tokenize(bundle)
    store.json("tokenized", tokens)
    all_results = []
    for fold in range(4):
        directory = work / f"fold-{fold}"
        prepare_fold(bundle, directory, tokens, fold)
        prefix = f"{phase}/fold-{fold}"
        progress(work, f"train-fold-{fold}", 1800)
        training = store.get(prefix + "/trained")
        if training is None:
            with (directory / "train.log").open("ab") as log:
                subprocess.run(
                    train_command(bundle, directory, store, prefix + "/train"),
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    check=True,
                    timeout=7200,
                )
            require(
                read(directory / "training-result.json")["valid"],
                "training did not complete",
            )

            def commit_training(p, directory=directory):
                shutil.copytree(directory / "adapter", p / "adapter")
                shutil.copyfile(
                    directory / "training-result.json", p / "training-result.json"
                )

            training = store.commit(prefix + "/trained", commit_training)
        progress(work, f"export-fold-{fold}", 900)
        export = store.get(prefix + "/export")
        if export is None:
            output = directory / "adapter.gguf"
            command = [
                sys.executable,
                str(bundle / "converter/convert_lora_to_gguf.py"),
                "--base",
                str(bundle / "model"),
                "--outfile",
                str(output),
                "--outtype",
                "f16",
                str(training / "adapter"),
            ]
            with (directory / "export.log").open("ab") as log:
                subprocess.run(
                    command,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    check=True,
                    timeout=600,
                )
            export = store.commit(
                prefix + "/export",
                lambda p, output=output: shutil.copyfile(output, p / "adapter.gguf"),
            )
        progress(work, f"evaluate-fold-{fold}", 7500)
        all_results.extend(
            fold_evaluation(
                store, bundle, directory, phase, fold, export / "adapter.gguf", tokens
            )
        )
    summary = analysis(all_results, read(bundle / "cohort.json")["examples"])
    summary.pop("execution")  # Only the supervisor can attest service restoration.
    store.json(phase + "/analysis", summary)
    progress(work, "complete")


def tensor_equal(a, b):
    import torch

    if isinstance(a, torch.Tensor):
        return (
            isinstance(b, torch.Tensor)
            and a.dtype == b.dtype
            and torch.equal(a.cpu(), b.cpu())
        )
    if isinstance(a, dict):
        return (
            isinstance(b, dict)
            and a.keys() == b.keys()
            and all(tensor_equal(a[k], b[k]) for k in a)
        )
    if isinstance(a, (list, tuple)):
        return (
            type(a) is type(b)
            and len(a) == len(b)
            and all(tensor_equal(x, y) for x, y in zip(a, b))
        )
    return a == b


def xpu_resume(store, work):
    import torch

    bundle = store.get("bundle")
    tokens = read(store.get("tokenized") / "value.json")
    prefix = "rehearsal/fold-0/train/steps"
    first = store.get(prefix + "/00000001")
    require(first is not None, "rehearsal step one missing")
    last = store.get(store.keys(prefix)[-1])
    prepare_fold(bundle, work, tokens, 0)
    destination = "recovery/xpu/train"
    store.commit(
        destination + "/steps/00000001",
        lambda p: shutil.copyfile(first / "training.pt", p / "training.pt"),
    )
    with (work / "resume.log").open("ab") as log:
        subprocess.run(
            train_command(bundle, work, store, destination),
            stdout=log,
            stderr=subprocess.STDOUT,
            check=True,
            timeout=7200,
        )
    restored = store.get(store.keys(destination + "/steps")[-1])
    expected = torch.load(last / "training.pt", map_location="cpu", weights_only=False)
    actual = torch.load(
        restored / "training.pt", map_location="cpu", weights_only=False
    )
    require(
        tensor_equal(expected, actual),
        "resumed XPU training differs from uninterrupted rehearsal",
    )
    atomic_json(
        work / "worker-result.json",
        {
            "equal": True,
            "expected": digest(last / "training.pt"),
            "actual": digest(restored / "training.pt"),
        },
    )


def sandbox_command(store, command, unavailable=None, bundle=None):
    bundle = bundle or store.get("bundle")
    args = [
        "/usr/bin/bwrap",
        "--die-with-parent",
        "--new-session",
        "--unshare-net",
        "--unshare-pid",
        "--ro-bind",
        "/",
        "/",
        "--ro-bind",
        str(bundle / "system-lib"),
        "/usr/lib",
        "--ro-bind",
        str(bundle / "runtime"),
        "/opt/mrgr-runtime",
        "--proc",
        "/proc",
        "--dev-bind",
        "/dev",
        "/dev",
        "--tmpfs",
        "/tmp",
    ]
    for root in store.roots:
        args += ["--bind", str(root), str(root)]
    if unavailable:
        args += ["--tmpfs", str(unavailable)]
    if (bundle / "python-origin.json").exists():
        args += [
            "--ro-bind",
            str(bundle / "python-base"),
            read(bundle / "python-origin.json")["prefix"],
        ]
    for source in (bundle / "external").rglob("*"):
        if source.is_file():
            args += [
                "--ro-bind",
                str(source),
                "/" + str(source.relative_to(bundle / "external")),
            ]
    args += [
        "--setenv",
        "HF_HUB_OFFLINE",
        "1",
        "--setenv",
        "TRANSFORMERS_OFFLINE",
        "1",
        "--setenv",
        "HF_HOME",
        "/tmp/hf",
        "--setenv",
        "TMPDIR",
        "/tmp",
        "--setenv",
        "PYTHONDONTWRITEBYTECODE",
        "1",
        "--setenv",
        "PYTHONNOUSERSITE",
        "1",
        "--unsetenv",
        "PYTHONPATH",
        "--unsetenv",
        "LD_PRELOAD",
        "--unsetenv",
        "LD_LIBRARY_PATH",
        "--setenv",
        "PATH",
        "/opt/mrgr-runtime/bin:/usr/bin:/bin",
        "--setenv",
        "ONEAPI_DEVICE_SELECTOR",
        "level_zero:0",
        "--setenv",
        "OCL_ICD_VENDORS",
        str(bundle / "icd"),
        "--setenv",
        "TOKENIZERS_PARALLELISM",
        "false",
    ]
    return args + ["/opt/mrgr-runtime/bin/python", *command]


def supervise(store, phase, command, work, gpu=True):
    bundle = store.get("bundle")
    c = read(bundle / "recipe.json")
    budget_phase = "experiment" if phase == "experiment" else "preflight"
    limit = EXPERIMENT_SECONDS if budget_phase == "experiment" else PREFLIGHT_SECONDS
    # Reserve cleanup before starting the child; never spend its allowance on work.
    Budget(store, budget_phase, limit, quantum=CLEANUP_SECONDS).tick()
    budgets = [Budget(store, budget_phase, limit)]
    if phase == "rehearsal":
        Budget(store, phase, REHEARSAL_SECONDS, quantum=CLEANUP_SECONDS).tick()
        budgets.append(Budget(store, phase, REHEARSAL_SECONDS))
    for budget in budgets:
        budget.tick()
    available = (
        int(
            next(
                x.split()[1]
                for x in Path("/proc/meminfo").read_text().splitlines()
                if x.startswith("MemAvailable:")
            )
        )
        * 1024
    )
    require(
        not gpu or available >= c["training_available_bytes"],
        "insufficient available host RAM",
    )
    attempt = uuid.uuid4().hex
    attempt_key = f"attempts/{phase}/{attempt}"
    store.json(
        attempt_key + "/started",
        {"at": time.time(), "command": command, "bundle": bundle_identity(bundle)},
    )
    mkdir(work)
    primary_error = restoration_error = None
    process = None
    lease = False
    started = time.monotonic()
    try:
        if gpu:
            require(api("/health")["status"] == "ok", "ordinary service unhealthy")
            require(
                c["served_model"] in [m["id"] for m in api("/v1/models")["data"]],
                "unexpected ordinary service",
            )
            require(
                all(not row["is_processing"] for row in api("/slots")),
                "ordinary service busy",
            )
            lease = True
            subprocess.run(["systemctl", "stop", c["service"]], check=True, timeout=120)
        progress(work, "launch", 900)
        with (work / "worker.log").open("ab") as log:
            process = subprocess.Popen(
                command, stdout=log, stderr=subprocess.STDOUT, start_new_session=True
            )
            while process.poll() is None:
                for budget in budgets:
                    budget.tick()
                require(
                    all(shutil.disk_usage(p).free >= 2 * GIB for p in store.roots),
                    "disk safety floor",
                )
                status_files = list(work.rglob("*status.json")) + list(
                    work.rglob("progress.json")
                )
                last = max(
                    [started]
                    + [
                        time.monotonic() - max(0, time.time() - p.stat().st_mtime)
                        for p in status_files
                    ]
                )
                progress_files = list(work.rglob("progress.json"))
                timeout = (
                    read(max(progress_files, key=lambda p: p.stat().st_mtime)).get(
                        "timeout", 900
                    )
                    if progress_files
                    else 900
                )
                require(time.monotonic() - last <= timeout, "progress watchdog expired")
                require(
                    sum(p.stat().st_size for p in work.rglob("*.log")) <= 512 * 1024**2,
                    "bounded log allowance exceeded",
                )
                time.sleep(2)
            require(
                process.returncode == 0,
                f"worker exited {process.returncode}; see {work}",
            )
    except BaseException as error:  # noqa: BLE001 -- restoration must also run on SIGINT/SystemExit.
        primary_error = repr(error)
    finally:
        if process is not None and process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=30)
        if lease:
            try:
                subprocess.run(
                    ["systemctl", "start", c["service"]], check=True, timeout=120
                )
                deadline = time.monotonic() + 120
                while True:
                    try:
                        if api("/health")["status"] == "ok":
                            require(
                                c["served_model"]
                                in [m["id"] for m in api("/v1/models")["data"]],
                                "restored service model mismatch",
                            )
                            break
                    except OSError:
                        pass
                    require(
                        time.monotonic() < deadline,
                        "ordinary service restoration timeout",
                    )
                    time.sleep(2)
            except BaseException as error:  # noqa: BLE001 -- never mask the primary failure.
                restoration_error = repr(error)
        result = {
            "elapsed": time.monotonic() - started,
            "primary_error": primary_error,
            "restoration_error": restoration_error,
            "at": time.time(),
        }
        try:
            store.json(attempt_key + "/finished", result)

            def archive(p):
                for file in work.rglob("*"):
                    if file.is_file() and file.suffix in [".log", ".json"]:
                        destination = p / file.relative_to(work)
                        mkdir(destination.parent)
                        shutil.copyfile(file, destination)
                atomic_json(p / "attempt.json", result)

            store.commit(attempt_key + "/artifacts", archive)
        except Exception as persistence_error:
            raise ExceptionGroup(
                "execution/cleanup and receipt persistence failed",
                [RuntimeError(json.dumps(result)), persistence_error],
            ) from persistence_error
    require(
        primary_error is None and restoration_error is None,
        "execution interrupted: " + json.dumps(result),
    )
    return result


def restore_probe(store, work, survivor):
    """Other disk is hidden by bwrap. Load a real saved adapter on the A770."""
    import torch

    bundle = survivor / "state/bundle"
    require(verify(bundle) is not None, "surviving bundle incomplete")
    count = 0
    for marker in (survivor / "state").rglob("COMMIT.json"):
        require(verify(marker.parent) is not None, "surviving transaction corrupt")
        count += 1
    tokens = read(survivor / "state/tokenized/value.json")
    prepare_fold(bundle, work, tokens, 0)
    source = max(
        (survivor / "state/rehearsal/fold-0/train/steps").glob("*/training.pt")
    )
    state = torch.load(source, map_location="cpu", weights_only=False)
    roots = [work / "restore-a", work / "restore-b"]
    for root in roots:
        mkdir(root)
        atomic_json(root / "VOLUME.json", {"test_only": True})
    scratch = Store(roots)
    key = f"restored/steps/{state['step']:08d}"
    scratch.commit(key, lambda p: shutil.copyfile(source, p / "training.pt"))
    with (work / "restore.log").open("ab") as log:
        subprocess.run(
            train_command(bundle, work, scratch, "restored"),
            check=True,
            stdout=log,
            stderr=subprocess.STDOUT,
            timeout=3600,
        )
    require(
        read(work / "training-result.json")["reload_equal"],
        "restored adapter reload failed",
    )
    atomic_json(
        work / "worker-result.json",
        {
            "transactions": count,
            "source_checkpoint": digest(source),
            "gpu_reload_equal": True,
        },
    )


def power_loss_check(store, vm, host):
    """Cut power through libvirt, never by powering off the experiment host."""
    import selectors
    import shlex

    from recovery_probe import POINTS

    require(
        vm and host and not vm.startswith("-") and not host.startswith("-"),
        "explicit disposable VM and SSH host required",
    )
    subprocess.run(
        ["virsh", "dominfo", vm], check=True, capture_output=True, timeout=30
    )
    bundle = store.get("bundle")
    code = bundle / "repo/experiments/lora"
    budget = Budget(store, "preflight", PREFLIGHT_SECONDS - CLEANUP_SECONDS)
    receipts = []
    ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host]
    guest_boot = subprocess.check_output(
        [*ssh, "cat /proc/sys/kernel/random/boot_id"], text=True, timeout=30
    ).strip()
    require(
        guest_boot != Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
        "refuse power test against this host",
    )
    guest_uuid = (
        subprocess.check_output(
            [*ssh, "cat /sys/class/dmi/id/product_uuid"], text=True, timeout=30
        )
        .strip()
        .lower()
    )
    domain_uuid = (
        subprocess.check_output(["virsh", "domuuid", vm], text=True, timeout=30)
        .strip()
        .lower()
    )
    require(guest_uuid == domain_uuid, "SSH target is not the selected libvirt guest")
    directory = "/var/tmp/mrgr-powercut-" + uuid.uuid4().hex
    subprocess.run([*ssh, "mkdir " + shlex.quote(directory)], check=True, timeout=30)
    subprocess.run(
        [
            "scp",
            "-o",
            "BatchMode=yes",
            *[str(code / p) for p in ["recovery_probe.py", "durable.py", "runtime.py"]],
            host + ":" + directory + "/",
        ],
        check=True,
        timeout=60,
    )
    fstype = subprocess.check_output(
        [*ssh, "findmnt -n -T " + shlex.quote(directory) + " -o FSTYPE"],
        text=True,
        timeout=30,
    ).strip()
    require(
        all(filesystem(p)["fstype"] == fstype for p in store.roots),
        "VM must exercise the actual replica filesystem type",
    )
    for point in POINTS:
        budget.tick()
        nonce = uuid.uuid4().hex
        args = [
            "python3",
            directory + "/recovery_probe.py",
            "arm",
            directory + "/" + point,
            point,
            nonce,
        ]
        process = subprocess.Popen(
            [*ssh, shlex.join(args)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                require(
                    bool(selector.select(timeout=60)),
                    "guest never armed the fault point",
                )
                armed = json.loads(process.stdout.readline())
            require(armed == {"armed": point, "nonce": nonce}, "wrong power-cut target")
            # domuuid and SSH boot identity are retained so the selected target is reviewable.
            vm_id = subprocess.check_output(
                ["virsh", "domuuid", vm], text=True, timeout=30
            ).strip()
            subprocess.run(
                ["virsh", "destroy", vm], check=True, capture_output=True, timeout=60
            )
            subprocess.run(
                ["virsh", "start", vm], check=True, capture_output=True, timeout=60
            )
            deadline = time.monotonic() + 300
            while True:
                budget.tick()
                try:
                    new_boot = subprocess.check_output(
                        [*ssh, "cat /proc/sys/kernel/random/boot_id"],
                        text=True,
                        stderr=subprocess.DEVNULL,
                        timeout=20,
                    ).strip()
                    if new_boot != guest_boot:
                        break
                except subprocess.SubprocessError:
                    pass
                require(
                    time.monotonic() < deadline, "VM did not reboot after power cut"
                )
                time.sleep(2)
            args[2] = "recover"
            recovered = json.loads(
                subprocess.check_output([*ssh, shlex.join(args)], text=True, timeout=60)
            )
            require(
                recovered
                == {"recovered": point, "nonce": nonce, "previous_retained": True},
                "guest restore failed",
            )
            receipts.append(
                {
                    "point": point,
                    "nonce": nonce,
                    "domain_uuid": vm_id,
                    "before_boot": guest_boot,
                    "after_boot": new_boot,
                    "response": recovered,
                }
            )
            guest_boot = new_boot
        finally:
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=30)
    qualification(store, "power-loss", {"filesystem": fstype, "faults": receipts})


def preflight(store, check, vm=None, host=None):
    bundle = freeze(store)
    code = bundle / "repo/experiments/lora/qualified.py"
    phase = "rehearsal" if check == "rehearsal" else "qualification-" + check
    work = store.roots[0] / "work" / phase
    worker = [
        str(code),
        "_worker",
        "--replicas",
        *map(str, store.roots),
        "--check",
        check,
        "--work",
        str(work),
    ]
    if check == "offline":
        command = sandbox_command(
            store,
            [
                "-m",
                "unittest",
                "discover",
                "-s",
                str(code.parent),
                "-p",
                "test_qualified.py",
            ],
        )
        result = supervise(store, phase, command, work, gpu=False)
        optimized = sandbox_command(
            store,
            [
                "-O",
                "-m",
                "unittest",
                "discover",
                "-s",
                str(code.parent),
                "-p",
                "test_qualified.py",
            ],
        )
        result["optimized"] = supervise(
            store, phase + "-optimized", optimized, work, gpu=False
        )
    elif check == "rehearsal":
        result = supervise(store, "rehearsal", sandbox_command(store, worker), work)
        result["charged_seconds"] = Budget(
            store, "rehearsal", REHEARSAL_SECONDS
        ).spent()
        require(
            max(result["elapsed"], result["charged_seconds"]) <= REHEARSAL_SECONDS,
            "full rehearsal exceeds 18 hours",
        )
        require(
            store.get("rehearsal/analysis") is not None, "full rehearsal incomplete"
        )
    elif check == "xpu-resume":
        require(
            store.get("qualification/rehearsal") is not None,
            "rehearsal must pass first",
        )
        result = supervise(store, phase, sandbox_command(store, worker), work)
        result["comparison"] = read(work / "worker-result.json")
    elif check in ["restore-primary", "restore-secondary"]:
        require(
            store.get("qualification/xpu-resume") is not None,
            "resume qualification must pass first",
        )
        index = 0 if check == "restore-primary" else 1
        survivor, unavailable = store.roots[index], store.roots[1 - index]
        work = survivor / "work" / phase
        code = survivor / "state/bundle/repo/experiments/lora/qualified.py"
        worker = [
            str(code),
            "_worker",
            "--replicas",
            *map(str, store.roots),
            "--check",
            check,
            "--work",
            str(work),
        ]
        result = supervise(
            store,
            phase,
            sandbox_command(store, worker, unavailable, survivor / "state/bundle"),
            work,
        )
        result["restore"] = read(work / "worker-result.json")
    elif check == "endurance":
        require(
            store.get("qualification/rehearsal") is not None,
            "rehearsal must pass first",
        )
        result = supervise(store, phase, sandbox_command(store, worker), work)
        require(
            result["elapsed"] >= ENDURANCE_SECONDS, "endurance shorter than 24 hours"
        )
        evidence = read(work / "worker-result.json")
        require(
            evidence["seconds"] >= ENDURANCE_SECONDS and evidence["iterations"] > 0,
            "endurance worker incomplete",
        )
        result["worker"] = evidence
    elif check == "storage-faults":
        result = storage_faults(store)
    elif check == "reboot":
        require(
            os.environ.get("INVOCATION_ID"),
            "reboot check must run through the installed persistent service",
        )
        boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        pending = store.get("reboot-armed")
        if pending is None:
            store.json(
                "reboot-armed",
                {"boot": boot, "bundle": bundle_identity(bundle), "at": time.time()},
            )
            print(
                "Reboot probe armed. A controlled host reboot and boot-service recovery must complete before qualification.",
                flush=True,
            )
            return False
        old = read(pending / "value.json")
        require(
            old["boot"] != boot and old["bundle"] == bundle_identity(bundle),
            "no verified host reboot yet",
        )
        result = {
            "before_boot": old["boot"],
            "after_boot": boot,
            "service_invocation": os.environ["INVOCATION_ID"],
        }
        require(
            api("/health")["status"] == "ok", "ordinary service unhealthy after reboot"
        )
    elif check == "power-loss":
        power_loss_check(store, vm, host)
        return True
    else:
        raise ValueError("unknown preflight check")
    qualification(store, check, result)
    return True


def worker(store, check, work):
    mkdir(work)
    if check in ["rehearsal", "experiment"]:
        workload(store, check, work)
    elif check == "xpu-resume":
        xpu_resume(store, work)
    elif check in ["restore-primary", "restore-secondary"]:
        restore_probe(store, work, store.roots[0 if check == "restore-primary" else 1])
    elif check == "endurance":
        started = time.monotonic()
        bundle = store.get("bundle")
        tokens = read(store.get("tokenized") / "value.json")
        session = uuid.uuid4().hex
        directory = work / session
        iteration = 0
        while time.monotonic() - started < ENDURANCE_SECONDS:
            trial = directory / f"iteration-{iteration:05d}"
            prepare_fold(bundle, trial, tokens, 0)
            progress(trial, "endurance-backward", 900)
            prefix = f"endurance/{session}/iteration-{iteration:05d}"
            command = train_command(bundle, trial, store, prefix + "/train")
            command[2] = "check"
            with (trial / "train.log").open("ab") as log:
                subprocess.run(
                    command,
                    check=True,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    timeout=3600,
                )
            export = store.get("rehearsal/fold-0/export")
            fold_evaluation(
                store, bundle, trial, prefix, 0, export / "adapter.gguf", tokens
            )
            store.json(
                f"endurance/{session}/receipts/{iteration:05d}",
                {"check": read(trial / "full-model-check.json"), "at": time.time()},
            )
            # Only endurance scratch is reclaimed, after two later cycles committed.
            if iteration >= 2:
                old = f"iteration-{iteration - 2:05d}"
                for root in store.roots:
                    shutil.rmtree(root / "state/endurance" / session / old)
                    sync_directory(root / "state/endurance" / session)
                shutil.rmtree(directory / old)
            iteration += 1
        atomic_json(
            work / "worker-result.json",
            {"seconds": time.monotonic() - started, "iterations": iteration},
        )
    else:
        raise ValueError("unknown worker check")


def unit_text(roots, controller):
    require(
        all(
            "\n" not in str(p) and '"' not in str(p) and "%" not in str(p)
            for p in [*roots, controller]
        ),
        "unsafe systemd path",
    )
    quote = lambda p: '"' + str(p).replace("\\", "\\\\") + '"'
    return f"""[Unit]
Description=Qualified recoverable Ornith LoRA experiment
After=local-fs.target
RequiresMountsFor={" ".join(quote(p) for p in roots)}
StartLimitIntervalSec=3600
StartLimitBurst=3

[Service]
Type=exec
ExecStart=/usr/bin/python3 {quote(controller)} _service --replicas {" ".join(quote(p) for p in roots)}
ExecStopPost=/usr/bin/systemctl start {recipe()["service"]}
Restart=on-failure
RestartSec=30
RestartPreventExitStatus=78
KillMode=control-group
TimeoutStopSec=300
MemoryMax={recipe()["training_memory_bytes"]}
MemorySwapMax=0
OOMPolicy=stop
LimitCORE=0

[Install]
WantedBy=multi-user.target
"""


def install_service(store):
    require(
        os.geteuid() == 0,
        "install-service needs root to install a persistent system unit",
    )
    freeze(store)
    registration = Path("/var/lib") / SERVICE / "registration.json"
    value = {
        "replicas": list(map(str, store.roots)),
        "bundle": bundle_identity(store.get("bundle")),
    }
    if registration.exists():
        require(
            read(registration) == value,
            "another experiment is registered; directory changes cannot reset it",
        )
    else:
        atomic_json(registration, value)
    # The small bootstrap remains on the OS disk; payload recovery uses either data disk.
    controller = registration.parent / "controller"
    mkdir(controller)
    source = store.get("bundle") / "repo/experiments/lora"
    for file in source.glob("*.py"):
        shutil.copyfile(file, controller / file.name)
    shutil.copyfile(source / "cv-config.json", controller / "cv-config.json")
    shutil.copyfile(source / "config.json", controller / "config.json")
    for root in store.roots:
        marker = read(root / "VOLUME.json")
        image = Path(marker["image"])
        require(image.is_file(), "reserved backing image missing")
        require(
            all(
                "\n" not in str(p) and "%" not in str(p) and '"' not in str(p)
                for p in [root, image]
            ),
            "unsafe mount path",
        )
        name = subprocess.check_output(
            ["systemd-escape", "--path", "--suffix=mount", str(root)], text=True
        ).strip()
        mount_unit = Path("/etc/systemd/system") / name
        mount_text = f'''[Unit]
Description=Reserved LoRA recovery volume
RequiresMountsFor="{image.parent}"
Before={SERVICE}.service

[Mount]
What="{image}"
Where="{root}"
Type=ext4
Options=loop

[Install]
WantedBy=local-fs.target
'''
        require(
            not mount_unit.exists() or mount_unit.read_text() == mount_text,
            "existing mount unit differs",
        )
        if not mount_unit.exists():
            with mount_unit.open("x") as stream:
                stream.write(mount_text)
                stream.flush()
                os.fsync(stream.fileno())
            sync_directory(mount_unit.parent)
        subprocess.run(
            ["systemd-analyze", "verify", str(mount_unit)], check=True, timeout=60
        )
        subprocess.run(["systemctl", "enable", name], check=True, timeout=60)
    text = unit_text(store.roots, controller / "qualified.py")
    unit = Path("/etc/systemd/system") / (SERVICE + ".service")
    require(not unit.exists() or unit.read_text() == text, "existing unit differs")
    if not unit.exists():
        with unit.open("x") as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        sync_directory(unit.parent)
    subprocess.run(["systemd-analyze", "verify", str(unit)], check=True, timeout=60)
    subprocess.run(["systemctl", "daemon-reload"], check=True, timeout=60)
    subprocess.run(["systemctl", "enable", SERVICE], check=True, timeout=60)


def intent(store, value):
    keys = store.keys("intents")
    store.json(f"intents/{len(keys):08d}", value)


def registered(store):
    registration = Path("/var/lib") / SERVICE / "registration.json"
    require(registration.exists(), "persistent service not installed")
    require(
        read(registration)
        == {
            "replicas": list(map(str, store.roots)),
            "bundle": bundle_identity(store.get("bundle")),
        },
        "registered experiment mismatch",
    )


def service(store):
    require(
        os.environ.get("INVOCATION_ID")
        and f"/{SERVICE}.service" in Path("/proc/self/cgroup").read_text(),
        "coordinator must run in its persistent systemd unit",
    )
    with store.lock():
        bundle = store.repair("bundle")
        registered(store)
        keys = store.keys("intents")
        if not keys:
            return
        request = read(store.get(keys[-1]) / "value.json")
        action = request["action"]
        if action == "qualify":
            checks = (
                [
                    "offline",
                    "storage-faults",
                    "rehearsal",
                    "xpu-resume",
                    "restore-primary",
                    "restore-secondary",
                    "endurance",
                    "reboot",
                ]
                if request["check"] == "all"
                else [request["check"]]
            )
            for check in checks:
                if store.get("qualification/" + check) is None and not preflight(
                    store, check
                ):
                    return
            return  # Power-loss VM needs an explicit disposable guest.
        require(action == "experiment", "unknown service intent")
        readiness(store)
        if store.get("experiment/verdict"):
            return
        code = bundle / "repo/experiments/lora/qualified.py"
        work = store.roots[0] / "work/experiment"
        args = [
            str(code),
            "_worker",
            "--replicas",
            *map(str, store.roots),
            "--check",
            "experiment",
            "--work",
            str(work),
        ]
        try:
            result = supervise(store, "experiment", sandbox_command(store, args), work)
            summary = read(store.get("experiment/analysis") / "value.json")
            store.json(
                "experiment/verdict",
                summary | {"execution": "PASS", "restoration": result},
            )
        except Exception as error:
            store.json(
                "interruptions/" + uuid.uuid4().hex,
                {"cause": "unknown", "error": repr(error), "at": time.time()},
            )
            if (
                Budget(
                    store, "experiment", EXPERIMENT_SECONDS - CLEANUP_SECONDS
                ).spent()
                >= EXPERIMENT_SECONDS - CLEANUP_SECONDS
            ):
                store.json(
                    "experiment/verdict",
                    {"execution": "FAIL", "reason": "active-time budget exhausted"},
                )
                return
            # Same frozen workload only; systemd permits at most three launches/hour.
            raise RuntimeError(
                "recoverable interruption; retained last committed state"
            ) from error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command",
        choices=[
            "audit",
            "provision",
            "restore-replica",
            "preflight",
            "install-service",
            "start",
            "resume",
            "status",
            "_service",
            "_worker",
        ],
    )
    parser.add_argument("--replicas", type=Path, nargs=2)
    parser.add_argument(
        "--check",
        choices=sorted(REQUIRED_CHECKS | {"experiment", "all"}),
        default="offline",
    )
    parser.add_argument("--work", type=Path)
    parser.add_argument(
        "--target", type=Path, help="registered mount path of the lost replica"
    )
    parser.add_argument(
        "--replacement-image",
        type=Path,
        help="new backing image on a replacement physical disk",
    )
    parser.add_argument("--vm", help="disposable libvirt domain for power-loss testing")
    parser.add_argument("--ssh-host", help="SSH alias of that disposable guest")
    args = parser.parse_args()
    if args.command == "audit":
        data = cohort()
        assets = source_assets()
        print(
            json.dumps(
                {
                    "cohort": {k: data[k] for k in ["folds", "excluded"]},
                    "cases": 31,
                    "lineages": 24,
                    "planned_requests": 186,
                    "capacity": storage_estimate(assets),
                    "execution_authorized": False,
                },
                indent=2,
            )
        )
        return
    require(args.replicas is not None, "--replicas is required")
    store = Store(args.replicas)
    if args.command == "provision":
        print(json.dumps(provision(args.replicas), indent=2))
    elif args.command == "restore-replica":
        require(
            args.target is not None and args.replacement_image is not None,
            "target and replacement image required",
        )
        print(
            json.dumps(
                restore_replica(store, args.target, args.replacement_image.absolute()),
                indent=2,
            )
        )
    elif args.command == "status":
        bundle = store.get("bundle")
        done = [c for c in sorted(REQUIRED_CHECKS) if store.get("qualification/" + c)]
        verdict = store.get("experiment/verdict")
        print(
            json.dumps(
                {
                    "frozen": bundle is not None,
                    "checks_passed": done,
                    "checks_missing": sorted(REQUIRED_CHECKS - set(done)),
                    "preflight_charged_seconds": Budget(
                        store, "preflight", PREFLIGHT_SECONDS
                    ).spent(),
                    "experiment_charged_seconds": Budget(
                        store, "experiment", EXPERIMENT_SECONDS
                    ).spent(),
                    "verdict": read(verdict / "value.json") if verdict else None,
                },
                indent=2,
            )
        )
    elif args.command == "_worker":
        require(args.work is not None, "worker directory required")
        require(
            os.environ.get("INVOCATION_ID")
            and f"/{SERVICE}.service" in Path("/proc/self/cgroup").read_text(),
            "worker requires the supervised service lease",
        )
        if args.check == "experiment":
            readiness(store)
        elif args.check not in ["restore-primary", "restore-secondary"]:
            validate_volumes(
                store.roots,
                read(store.get("bundle") / "capacity.json")["required_per_replica"],
            )
        worker(store, args.check, args.work)
    elif args.command == "_service":
        service(store)
    elif args.command == "install-service":
        with store.lock():
            install_service(store)
    elif args.command == "preflight":
        with store.lock():
            if args.check == "power-loss":
                preflight(store, args.check, args.vm, args.ssh_host)
                return
            registered(store)
            intent(store, {"action": "qualify", "check": args.check})
        subprocess.run(["systemctl", "start", SERVICE], check=True, timeout=60)
    elif args.command in ["start", "resume"]:
        with store.lock():
            ready = readiness(store)
            registered(store)
            require(
                store.get("experiment/verdict") is None, "experiment already terminal"
            )
            store.json("readiness", ready)
            intent(store, {"action": "experiment"})
        subprocess.run(["systemctl", "start", SERVICE], check=True, timeout=60)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError, TimeoutError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(78)
