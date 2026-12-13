"""CPU qualification: real process deaths, durable recovery and experiment accounting.

GPU, reboot, full-volume and VM power-cut qualifications have separate receipts.
"""

import copy
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from durable import (
    Budget,
    Store,
    atomic_json,
    capture_training,
    read,
    restore_training,
    verify,
)
from evaluate import classify, schedule
from pilot import decode
from qualified import (
    analysis,
    group_folds,
    readiness,
    request_once,
    target,
    tensor_equal,
    unit_text,
)


def example(i):
    return {
        "id": str(i),
        "lineage": "org/" + str(i),
        "fold": i % 4,
        "cell": "blend/module",
        "messages": [{"role": "user", "content": "choose"}],
        "candidate_labels": {"good": True, "bad": False},
        "baselines": {"first-displayed": "bad"},
    }


def response(choice="good", tokens=2):
    return json.dumps(
        {
            "choices": [
                {
                    "finish_reason": "stop",
                    "message": {"content": json.dumps({"choice": choice})},
                }
            ],
            "usage": {"prompt_tokens": tokens, "completion_tokens": 3},
        }
    ).encode()


class DurableTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.roots = [Path(self.directory.name) / name for name in ["a", "b"]]
        for root in self.roots:
            root.mkdir()
            atomic_json(root / "VOLUME.json", {"test_only": True})
        self.store = Store(self.roots)

    def test_mirrored_commit_is_immutable_and_checksums_content(self):
        self.store.json("one", {"value": 1})
        self.assertEqual(
            verify(self.roots[0] / "state/one"), verify(self.roots[1] / "state/one")
        )
        with self.assertRaisesRegex(ValueError, "immutable"):
            self.store.json("one", {"value": 2})
        (self.roots[0] / "state/one/value.json").write_text("damaged")
        self.assertEqual(self.store.get("one"), self.roots[1] / "state/one")
        self.store.repair("one")
        self.assertEqual(read(self.store.get("one") / "value.json"), {"value": 1})
        self.assertTrue(list((self.roots[0] / "state").glob(".damaged-*")))

    def test_missing_replica_allows_reads_but_not_new_commits(self):
        self.store.json("one", {"value": 1})
        self.roots[0].rename(self.roots[0].with_name("unavailable"))
        self.assertEqual(read(self.store.get("one") / "value.json"), {"value": 1})
        with self.assertRaisesRegex(ValueError, "unavailable"):
            self.store.json("two", {"value": 2})

    def test_both_corrupt_or_disagree_cannot_silently_roll_back(self):
        from durable import seal

        self.store.json("one", {"value": 1})
        atomic_json(self.roots[1] / "state/one/value.json", {"value": 2})
        seal(self.roots[1] / "state/one")
        with self.assertRaisesRegex(ValueError, "disagree"):
            self.store.get("one")
        for root in self.roots:
            (root / "state/one/value.json").write_text("corrupt")
        with self.assertRaisesRegex(ValueError, "all replicas corrupt"):
            self.store.get("one")

    def test_real_sigkill_at_each_transaction_boundary(self):
        self.store.json("previous", {"value": 0})
        for point in [
            "before_write",
            "after_write",
            "after_seal",
            "after_primary",
            "after_replica",
        ]:
            with self.subTest(point=point):
                code = """import os, signal, sys
from pathlib import Path
from durable import Store, atomic_json
s = Store([Path(p) for p in sys.argv[1:3]])
def fault(at):
    if at == sys.argv[3]: os.kill(os.getpid(), signal.SIGKILL)
s.commit(sys.argv[3], lambda p: atomic_json(p/'value.json', {'value': 1}), fault=fault)
"""
                result = subprocess.run(
                    [sys.executable, "-c", code, *map(str, self.roots), point],
                    cwd=Path(__file__).parent,
                    capture_output=True,
                    timeout=30,
                    check=False,
                )
                self.assertEqual(result.returncode, -9, result.stderr)
                self.assertEqual(
                    read(self.store.get("previous") / "value.json"), {"value": 0}
                )
                with self.store.lock():
                    self.assertFalse(list(self.roots[0].rglob(".pending-*")))
                    self.store.json(point, {"value": 1})
                self.assertEqual(
                    verify(self.roots[0] / "state" / point),
                    verify(self.roots[1] / "state" / point),
                )

    def test_fsync_failure_is_not_a_commit(self):
        self.store.json("previous", {"value": 0})
        with (
            patch("durable.os.fsync", side_effect=OSError("injected EIO")),
            self.assertRaises(OSError),
        ):
            self.store.json("new", {"value": 1})
        self.assertIsNone(self.store.get("new"))
        self.assertIsNotNone(self.store.get("previous"))

    def test_duplicate_coordinators_cannot_write(self):
        with (
            self.store.lock(),
            self.assertRaises(BlockingIOError),
            Store(self.roots).lock(),
        ):
            self.fail("second coordinator entered")

    def test_invalid_paths_and_symlinks_fail(self):
        for key in ["../escape", "/absolute", ".", ".pending-reserved", "a/.hidden"]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                self.store.json(key, {"bad": True})
        with self.assertRaisesRegex(ValueError, "symlink"):
            self.store.commit(
                "link", lambda p: (p / "outside").symlink_to("/etc/passwd")
            )

    def test_budget_is_prepaid_and_survives_restarts(self):
        with patch("durable.time.monotonic", return_value=0):
            budget = Budget(self.store, "experiment", 120)
            budget.tick()
            budget.tick()
            self.assertEqual(budget.spent(), 60)
            Budget(self.store, "experiment", 120).tick()
            self.assertEqual(budget.spent(), 120)
            with self.assertRaises(TimeoutError):
                Budget(self.store, "experiment", 120).tick()

    def test_response_survives_crash_before_classification(self):
        e = example(0)
        row = schedule([e], 1, 20260916)[0]
        calls = []

        def transport(request):
            calls.append(request)
            return response()

        with (
            patch(
                "qualified.classify",
                side_effect=RuntimeError("crash after raw response"),
            ),
            self.assertRaises(RuntimeError),
        ):
            request_once(self.store, "requests", row, e, {}, transport, 2)
        result = request_once(self.store, "requests", row, e, {}, transport, 2)
        self.assertTrue(result["success"])
        self.assertEqual(len(calls), 1)
        self.assertEqual(
            request_once(self.store, "requests", row, e, {}, transport, 2), result
        )
        self.assertEqual(len(calls), 1)

    def test_interrupted_delivery_replays_same_request_and_retains_attempt(self):
        e = example(0)
        row = schedule([e], 1, 20260916)[0]
        calls = []

        def transport(request):
            calls.append(request)
            if len(calls) == 1:
                raise TimeoutError("connection lost")
            return response()

        with self.assertRaises(TimeoutError):
            request_once(self.store, "requests", row, e, {}, transport, 2)
        request_once(self.store, "requests", row, e, {}, transport, 2)
        self.assertEqual(calls[0], calls[1])
        self.assertEqual(len(self.store.keys("requests/" + row["id"] + "/attempts")), 2)
        self.assertEqual(len(self.store.keys("requests/" + row["id"] + "/errors")), 1)

    def test_model_format_failure_is_committed_without_resampling(self):
        e = example(0)
        row = schedule([e], 1, 20260916)[0]
        result = request_once(
            self.store, "requests", row, e, {}, lambda _: response("invalid"), 2
        )
        self.assertEqual(result["outcome"], "format-failure")
        again = request_once(
            self.store, "requests", row, e, {}, lambda _: self.fail("resampled"), 2
        )
        self.assertEqual(result, again)

    def test_bad_transport_body_is_preserved_and_not_resampled(self):
        e = example(0)
        row = schedule([e], 1, 20260916)[0]
        with self.assertRaises(json.JSONDecodeError):
            request_once(
                self.store, "requests", row, e, {}, lambda _: b"broken HTTP body", 2
            )
        with self.assertRaises(json.JSONDecodeError):
            request_once(
                self.store, "requests", row, e, {}, lambda _: self.fail("resampled"), 2
            )

    def test_gate_rejects_missing_checks_and_wrong_bundle(self):
        self.store.commit(
            "bundle",
            lambda p: atomic_json(p / "capacity.json", {"required_per_replica": 1}),
        )
        atomic_json(
            self.roots[0] / "host.json",
            {"kernel": os.uname().release, "machine": os.uname().machine},
        )
        with (
            patch("qualified.validate_volumes"),
            patch(
                "qualified.read",
                side_effect=lambda p: (
                    {"kernel": os.uname().release, "machine": os.uname().machine}
                    if p.name == "host.json"
                    else read(p)
                ),
            ),
        ):
            with self.assertRaisesRegex(ValueError, "qualification missing"):
                readiness(self.store)
            from qualified import REQUIRED_CHECKS

            for check in REQUIRED_CHECKS:
                self.store.json("qualification/" + check, {"bundle": "wrong"})
            with self.assertRaisesRegex(ValueError, "another bundle"):
                readiness(self.store)

    def test_primary_and_restoration_failures_are_both_retained(self):
        from qualified import recipe, supervise

        self.store.commit("bundle", lambda p: atomic_json(p / "recipe.json", recipe()))
        process = Mock(returncode=7)
        process.poll.return_value = 7

        def command(args, **kwargs):
            if args[:2] == ["systemctl", "start"]:
                raise subprocess.CalledProcessError(
                    1, args, stderr="restoration failed"
                )
            return Mock(returncode=0)

        def fake_api(path):
            return {
                "/health": {"status": "ok"},
                "/v1/models": {"data": [{"id": recipe()["served_model"]}]},
                "/slots": [],
            }[path]

        with (
            patch("qualified.api", side_effect=fake_api),
            patch("qualified.subprocess.Popen", return_value=process),
            patch("qualified.subprocess.run", side_effect=command),
            patch(
                "qualified.read",
                side_effect=lambda p: (
                    read(p) | {"training_available_bytes": 0}
                    if p.name == "recipe.json"
                    else read(p)
                ),
            ),
            self.assertRaisesRegex(ValueError, "execution interrupted"),
        ):
            supervise(self.store, "test", ["false"], self.roots[0] / "work")
        records = list(
            (self.roots[0] / "state/attempts/test").glob("*/finished/value.json")
        )
        self.assertEqual(len(records), 1)
        record = read(records[0])
        self.assertIn("worker exited 7", record["primary_error"])
        self.assertIn("CalledProcessError", record["restoration_error"])

    def test_rehearsal_deadline_cannot_reset_after_interruption(self):
        from qualified import recipe, supervise

        self.store.commit("bundle", lambda p: atomic_json(p / "recipe.json", recipe()))
        process = Mock(returncode=7)
        process.poll.return_value = 7
        with (
            patch("qualified.REHEARSAL_SECONDS", 120),
            patch("qualified.CLEANUP_SECONDS", 60),
            patch("qualified.subprocess.Popen", return_value=process) as launch,
        ):
            with self.assertRaisesRegex(ValueError, "worker exited 7"):
                supervise(
                    self.store,
                    "rehearsal",
                    ["false"],
                    self.roots[0] / "work",
                    gpu=False,
                )
            with self.assertRaisesRegex(TimeoutError, "budget exhausted"):
                supervise(
                    self.store,
                    "rehearsal",
                    ["false"],
                    self.roots[0] / "work",
                    gpu=False,
                )
        self.assertEqual(launch.call_count, 1)
        self.assertEqual(Budget(self.store, "rehearsal", 120).spent(), 120)

    def test_frozen_executable_survives_loss_of_its_original_and_primary(self):
        from qualified import freeze

        source = Path(self.directory.name) / "source"
        source.mkdir()
        executable = source / "probe"
        executable.write_text("#!/bin/sh\nprintf 'recovered\\n'\n")
        executable.chmod(0o755)
        atomic_json(source / "checkpoint.json", {"test_only": True})
        with (
            patch("qualified.cv.TRAINING", source),
            patch("qualified.cohort", return_value={"inputs": {}}),
            patch(
                "qualified.source_assets",
                return_value={"runtime/bin/probe": executable},
            ),
            patch("qualified.validate_volumes"),
        ):
            freeze(self.store)
        executable.unlink()
        self.roots[0].rename(self.roots[0].with_name("unavailable"))
        recovered = self.store.get("bundle") / "runtime/bin/probe"
        self.assertEqual(
            subprocess.check_output([str(recovered)], text=True, timeout=10),
            "recovered\n",
        )

    def test_complete_mocked_workload_resumes_without_training_or_resampling(self):
        from qualified import recipe, workload

        examples = [example(i) for i in range(8)]
        tokens = {
            "examples": [
                e | {"input_ids": [1, 2, 3], "target_start": 2} for e in examples
            ],
            "prompts": {e["id"]: [1, 2] for e in examples},
        }

        def bundle(p):
            atomic_json(p / "recipe.json", recipe())
            atomic_json(p / "cohort.json", {"examples": examples})
            atomic_json(
                p / "checkpoint.json", {"revision": recipe()["revision"], "files": {}}
            )

        self.store.commit("bundle", bundle)
        calls = []

        def command(args, **kwargs):
            calls.append(args)
            if args[1].endswith("train.py"):
                work = Path(args[3])
                (work / "adapter").mkdir(exist_ok=True)
                (work / "adapter/adapter.safetensors").write_bytes(b"test adapter")
                atomic_json(work / "training-result.json", {"valid": True})
            else:
                Path(args[args.index("--outfile") + 1]).write_bytes(b"test gguf")
            return Mock(returncode=0)

        def fake_api(path, *args):
            return {
                "/completion": {"content": "4"},
                "/apply-template": {"prompt": "<think>\n\n</think>"},
                "/tokenize": {"tokens": [1, 2]},
            }[path]

        server = Mock()
        work = self.roots[0] / "work"
        work.mkdir()
        with (
            patch("qualified.tokenize", return_value=tokens),
            patch("qualified.subprocess.run", side_effect=command),
            patch("qualified.Server", return_value=server),
            patch("qualified.api", side_effect=fake_api),
            patch(
                "urllib.request.urlopen",
                side_effect=lambda *a, **k: io.BytesIO(response()),
            ) as transport,
        ):
            workload(self.store, "rehearsal", work)
            count = transport.call_count
            self.assertEqual(count, 48)
            self.assertEqual(len(calls), 8)
            workload(self.store, "rehearsal", work)
            self.assertEqual(transport.call_count, count)
            self.assertEqual(len(calls), 8)
        result = read(self.store.get("rehearsal/analysis") / "value.json")
        self.assertEqual(result["recorded"], 48)
        self.assertEqual(result["benefit"], "FAIL")
        self.assertNotIn("execution", result)


class ScienceTests(unittest.TestCase):
    def test_target_ignores_display_order_and_handles_no_pass(self):
        labels = {"a": True, "b": True, "c": False}
        self.assertEqual(target(labels), target(dict(reversed(list(labels.items())))))
        self.assertEqual(target({"a": False}), {"choice": "halt"})
        with self.assertRaises(ValueError):
            target({"a": None})

    def test_group_balance_and_connected_components(self):
        from test_cross_validate import case

        cases = [case(i) for i in range(24)]
        for i in range(24, 31):
            c = case(i)
            c["cluster_id"] = cases[0]["cluster_id"]
            c["repository_provenance"] = cases[0]["repository_provenance"]
            cases.append(c)
        assignment = group_folds(cases)
        self.assertEqual(assignment, group_folds(list(reversed(cases))))
        self.assertEqual(len({r["group"] for r in assignment.values()}), 24)
        for f in range(4):
            self.assertEqual(
                len({r["group"] for r in assignment.values() if r["fold"] == f}), 6
            )
        self.assertEqual(assignment["0"], assignment["30"])

    def test_equal_lineage_metric_does_not_weight_large_lineages_more(self):
        examples = [example(i) for i in range(4)]
        for e in examples[:3]:
            e["lineage"] = "large"
        results = []
        for row in schedule(examples, 3, 20260916):
            good = row["condition"] == "adapter" and row["case"] == "3"
            results.append(
                row | {"success": good, "outcome": "success" if good else "abstention"}
            )
        result = analysis(results, examples)
        self.assertEqual(result["gain"], 0.5)
        self.assertEqual(result["case_weighted"]["adapter"]["success"], 0.25)
        self.assertEqual(result["benefit"], "PASS")
        for broken in [
            results[:-1],
            results + [results[0]],
            [results[0]] + results[:-1],
        ]:
            with self.assertRaises(ValueError):
                analysis(broken, examples)
        missing = copy.deepcopy(results)
        missing[0]["success"] = None
        with self.assertRaises(ValueError):
            analysis(missing, examples)

    def test_threshold_failure_is_binary_and_wrong_seeds_fail_integrity(self):
        examples = [example(0)]
        results = [
            row | {"success": False, "outcome": "abstention"}
            for row in schedule(examples, 3, 20260916)
        ]
        self.assertEqual(analysis(results, examples)["benefit"], "FAIL")
        results[0]["seed"] += 1
        with self.assertRaisesRegex(ValueError, "identity"):
            analysis(results, examples)

    def test_exact_five_point_gain_does_not_pass_strict_threshold(self):
        examples = [example(i) for i in range(20)]
        results = [
            row
            | {
                "success": row["case"] == "0" and row["condition"] == "adapter",
                "outcome": "abstention",
            }
            for row in schedule(examples, 1, 20260916)
        ]
        self.assertEqual(analysis(results, examples, 1)["benefit"], "FAIL")

    def test_decoding_and_response_validation_work_with_optimization(self):
        for text in [
            '{"choice":"good","extra":1}',
            '{"choice":"good","choice":"bad"}',
            "[]",
            '{"choice":1}',
        ]:
            with self.subTest(text=text), self.assertRaises(ValueError):
                decode(text, {"good": True})
        value = json.loads(response())
        value["usage"]["prompt_tokens"] = True
        with self.assertRaises(ValueError):
            classify(value, {"good": True})

    def test_persistent_service_has_bounded_restarts_and_cleanup(self):
        text = unit_text(
            [Path("/disk-a/run"), Path("/disk-b/run")], Path("/opt/controller.py")
        )
        for token in [
            "WantedBy=multi-user.target",
            "Restart=on-failure",
            "StartLimitBurst=3",
            "ExecStopPost=",
            "KillMode=control-group",
            "MemoryMax=",
            "RequiresMountsFor=",
        ]:
            self.assertIn(token, text)
        with self.assertRaises(ValueError):
            unit_text([Path("/bad\npath"), Path("/b")], Path("/c"))


class TrainingResumeTests(unittest.TestCase):
    def test_dropout_adamw_rng_and_cursor_resume_exactly_on_cpu(self):
        try:
            import torch
        except ImportError:
            self.skipTest(
                "pinned training environment supplies torch for qualification"
            )
        import random

        torch.manual_seed(18)
        random.seed(18)
        model = torch.nn.Sequential(torch.nn.Linear(3, 3), torch.nn.Dropout(0.2))
        optimizer = torch.optim.AdamW(model.parameters(), lr=0.01)
        order = [["one"], ["two"], ["three"]]

        def update():
            optimizer.zero_grad()
            value = torch.randn(2, 3) * random.random()
            loss = model(value).square().mean()
            loss.backward()
            optimizer.step()
            return loss.item()

        losses = [update()]
        saved = copy.deepcopy(capture_training(model, optimizer, 1, order, losses))
        losses += [update(), update()]
        expected = copy.deepcopy(capture_training(model, optimizer, 3, order, losses))
        other = torch.nn.Sequential(torch.nn.Linear(3, 3), torch.nn.Dropout(0.2))
        other_optimizer = torch.optim.AdamW(other.parameters(), lr=0.01)
        step, restored_losses = restore_training(other, other_optimizer, saved, order)
        self.assertEqual(step, 1)
        model, optimizer = other, other_optimizer
        restored_losses += [update(), update()]
        actual = capture_training(model, optimizer, 3, order, restored_losses)
        self.assertTrue(tensor_equal(expected, actual))
        with self.assertRaisesRegex(ValueError, "order drift"):
            restore_training(model, optimizer, saved, list(reversed(order)))


if __name__ == "__main__":
    unittest.main()
