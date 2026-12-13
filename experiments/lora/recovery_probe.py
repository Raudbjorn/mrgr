"""Guest-side power-cut probe; only runs inside an explicitly selected disposable VM."""

import argparse
import json
import signal
from pathlib import Path

from durable import Store, atomic_json, require
from runtime import read

POINTS = (
    "before_write",
    "after_write",
    "after_seal",
    "after_primary",
    "after_replica",
    "acknowledged",
)


def probe(mode, directory, point, nonce):
    roots = [directory / "a", directory / "b"]
    if mode == "arm":
        require(not directory.exists(), "power-cut attempt already exists")
        for root in roots:
            root.mkdir(parents=True)
            atomic_json(root / "VOLUME.json", {"test_only": True})
    store = Store(roots)
    old = {"nonce": nonce, "generation": 0}
    new = {"nonce": nonce, "generation": 1}
    if mode == "arm":
        store.json("old", old)

        def stop(at):
            if at == point:
                print(json.dumps({"armed": point, "nonce": nonce}), flush=True)
                while True:
                    signal.pause()

        store.commit("new", lambda p: atomic_json(p / "value.json", new), fault=stop)
        stop("acknowledged")
    else:
        require(read(store.get("old") / "value.json") == old, "acknowledged state lost")
        if point == "acknowledged":
            require(store.get("new") is not None, "acknowledged successor lost")
        store.json("new", new)
        for root in roots:
            require(read(root / "state/new/value.json") == new, "recovery differs")
        print(
            json.dumps({"recovered": point, "nonce": nonce, "previous_retained": True}),
            flush=True,
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["arm", "recover"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("point", choices=POINTS)
    parser.add_argument("nonce")
    args = parser.parse_args()
    probe(args.mode, args.directory, args.point, args.nonce)
