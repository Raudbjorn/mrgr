# Ornith-1.5-9B selector pilot

This workspace implements the September 14 amendment. Historical H0 evidence is immutable;
training reuse deliberately lifts its original quarantine. These cases cannot become evaluation data.

Prepared data: `/mnt/mrgr/ornith-lora/runs/9b-selector-2026-09-14-r2/prepared.json`.
All 60 cases passed fresh oracle validation. Training feasibility artifacts and subsequent training live
in `/mnt/mrgr/ornith-lora/runs/9b-training-2026-09-15`.

Run Python stages using `/mnt/mrgr/ornith-lora/venv/bin/python`. `runtime.guarded` supplies the pinned
PATH, Hugging Face cache, Level Zero selector and Intel-only OpenCL directory. GPU stages require an idle
9B service and run inside a bounded systemd unit that stops/restores that service. No system driver
configuration is changed. Failed attempts are preserved; do not overwrite or silently retry them.

Stages:

1. `full_model.py RUN`: metadata-only text-class NF4 coverage, exact checkpoint-key mapping,
   template/token-boundary checks, length exclusions, and a correctly shaped fixture adapter.
2. `download_weights.py RUN`: fetch the pinned checkpoint and hash its shards.
3. `train.py check RUN`: full model load, 512/2048-token synthetic and longest admitted-example
   backward updates, frozen-weight checks, disabled-adapter equivalence and save/reload equivalence.
4. `export_check.py convert RUN`: convert the pinned base and tested adapter with the installed
   llama.cpp source; quantize the base through the same fixed path used for subsequent deployment.
5. `export_check.py serve RUN`: load the converted base plus adapter and exercise enabled/disabled
   adapter execution. This is deployment feasibility, not a correctness or efficacy evaluation.
6. `train.py train RUN`: requires both full-model and export success receipts; train the frozen
   three-epoch, accumulation-four recipe and write per-step checkpoints plus the final adapter.

Launch stages through `runtime.guarded`; direct GPU execution bypasses service isolation and budget
accounting. The historical `pilot.py` preparation CLI is retained for its frozen data-preparation run;
the new full-model stages above supersede its unfinished train/evaluate dispatch. No evaluation of
fresh lineages is claimed by these scripts.

Training excludes three examples above 4,096 tokens; none is truncated. The resulting 57 cases imply
45 optimizer updates (15 per epoch, including the final partial accumulation group). Warmup is three
updates. Supervision covers only the final JSON and assistant terminator; no reasoning is invented.

The optional Transformers caching allocator warmup is disabled in-process: its single 7 GiB request
was rejected by XPU even on an empty device. Actual model tensor allocations remain unchanged.
The frozen NF4 base uses BF16 compute, embedding and output-head weights. Generic k-bit preparation
is intentionally avoided because its FP32 upcast would change this memory budget. Input gradients and
checkpointing are enabled explicitly. No model-weight CPU offload is permitted.

Checks: `python -m unittest discover -s experiments/lora -p 'test_*.py'` using the pinned environment.
Receipts, checkpoints and logs under the run directory determine actual completion; this README does
not assert that training or deployment has passed.

### Implemented repair-round runner (2026-09-15)

`python3 experiments/lora/revision.py start RUN_DIRECTORY` now implements the
complete one-round path: additive prior-outcome correction, typed exposure
ledger, frozen compact-repository frame, final-adapter GGUF export, eight-case
in-sample pipeline check, bounded acquisition, full oracle admission, fixed
four-cell allocation and conditional 144-request heldout evaluation. It runs as
a native systemd service and restores the ordinary inference service on exit.

The active run is `/mnt/mrgr/ornith-lora/runs/9b-revision-2026-09-15` and its unit
is `mrgr-lora-9b-revision-20260915`. Inspect `execution.json`, `status.json`,
`in-sample/status.json` and `acquisition/status.json`; terminal findings go to
`result.json`. `revision.json` freezes sampler, budget and input hashes. Do not
edit its instrument while the unit is running. A fresh run directory is mandatory;
this CLI does not silently restart an entire partially executed acquisition.
Inference exchanges have a separate identical-input, one-infrastructure-retry
policy; completed results are never resampled.

The original attempt is **INCOMPLETE (instrument)**. The appended correction
names its five receipts; no original record is overwritten. Any revised cell
shortfall remains INCOMPLETE, not a supply-absence or model-quality claim. The
in-sample check is never an efficacy estimate. There is no cross-validation or
additional acquisition round in this protocol.

Checks: `python3 -m unittest discover -s experiments/lora -p test_revision.py`,
`node evidence/h0/go-screen-repair.test.mjs`, and the existing Go screener,
behavioral runner and runtime checks. No new package dependency was installed.


### Terminal closeout and separately authorized diagnostic

The acquisition revision and original Q8 secondary are terminal. Do not use the
old `revision.py start` recipe to extend this pilot. See the public closeout in
`evidence/h0/ornith-9b-closeout-2026-09-15/README.md` and the dated fidelity-closeout
amendment. `q8_secondary.py diagnostic-start RUN_DIRECTORY` is the new one-shot,
in-sample diagnostic entry point; the old secondary start is rejected. Its unit
uses a launch-time deadline and a 16 GiB host memory cap, with service restoration
on terminal exit. It does not acquire data, retrain or perform held-out inference.

`export_closeout.py` exports portable receipt derivatives with both original and
export hashes. Executed source snapshots remain exact bytes; later source repairs
are separate commits and must not be represented as the original instrument.


### Cross-validation review (2026-09-17)

`python3 experiments/lora/cross_validate.py audit NEW_DIRECTORY` performs only
an offline audit. It reserves a fresh directory, never overwrites public evidence,
and exits nonzero because the registered experiment is closed. The corrected
saved-receipt classification finds 72 ordinary rejections and 26/57 cases below
the two-control requirement. No oracle or model is called.

`repair_control.mjs freeze/run` is retired and always fails without writing files.
The sole authorized attempt already terminated on environment drift. Choosing a
new directory cannot authorize a retry. There is no training coordinator or
successful correction-receipt consumer in this closed protocol.

`export_cv_review.py AUDIT_DIRECTORY NEW_PUBLIC_DIRECTORY` explicitly exports
portable derivatives and refuses to overwrite an existing export. The original
September 16 JSON and preregistration documents remain unchanged. See
`evidence/h0/ornith-9b-cv-review-2026-09-17/README.md` and the September 17 protocol
clarification for evidence, limitations and unresolved design decisions.

### Qualified, recoverable experiment (2026-09-18)

The new [protocol](../../docs/planning/final/phase-3-h0-evidence-utility/lora-experiments-2026-09-08/ornith-9b-qualified-2026-09-18.md)
uses the 31 verified cases, four folds of six independent groups, and 186 paired
results. It has separate binary execution and benefit verdicts. Historical
commands above retain their closed behavior.

`qualified.py audit` rechecks saved admission receipts and model artifacts, builds
the prospective folds, and estimates storage without loading a model or changing
services. On the inspected host, the reservation is two **56 GiB** images, on
different physical disks, plus two GiB free outside each image. None of the
candidate disks currently meets this requirement. This is a launch blocker.

Once space is available, choose new mount paths on those disks. The examples
below do not authorize deleting files to make space:

```sh
python3 experiments/lora/qualified.py audit
sudo python3 experiments/lora/qualified.py provision --replicas /mnt/ssd1/qualified /mnt/nvme1/qualified
sudo python3 experiments/lora/qualified.py install-service --replicas /mnt/ssd1/qualified /mnt/nvme1/qualified
sudo python3 experiments/lora/qualified.py preflight --check all --replicas /mnt/ssd1/qualified /mnt/nvme1/qualified
python3 experiments/lora/qualified.py status --replicas /mnt/ssd1/qualified /mnt/nvme1/qualified
```

Provisioning only formats new private image files. Installation enables a
persistent unit and its mount units; it does not start a scored run. Preflight
runs under that unit with a shared 48-hour charged budget. The reboot check arms
a durable marker; a controlled host reboot must then exercise the enabled unit.
The VM power-cut check is separate and requires an explicitly selected disposable
guest with Python, SSH access, and matching ext4 storage:

```sh
sudo python3 experiments/lora/qualified.py preflight --check power-loss --vm DISPOSABLE_DOMAIN --ssh-host DISPOSABLE_SSH_ALIAS --replicas /mnt/ssd1/qualified /mnt/nvme1/qualified
sudo python3 experiments/lora/qualified.py start --replicas /mnt/ssd1/qualified /mnt/nvme1/qualified
```

The power test forcibly stops and restarts that VM six times. Its SSH DMI UUID
must match the libvirt domain. It never powers off the experiment host. `start`
refuses missing/stale qualifications, shared physical disks, insufficient
capacity, environment drift, a different registration, or a terminal run.

`resume` restarts the same registered experiment and ledger. Restore the previous
committed optimizer update or request; partially accumulated gradients and
unknown-delivery requests are replayed. Never resample a committed answer.
Persistent mechanical faults stop after bounded retries. Status remains
resumable until the run completes or the budget produces an execution failure;
an incomplete run has no benefit verdict.

After one disk fails, stop the unit, supply a new backing image on another disk,
and rebuild the same registered mount path:

```sh
sudo python3 experiments/lora/qualified.py restore-replica --target /mnt/ssd1/qualified --replacement-image /mnt/NEW_DISK/qualified.ext4 --replicas /mnt/ssd1/qualified /mnt/nvme1/qualified
sudo python3 experiments/lora/qualified.py resume --replicas /mnt/ssd1/qualified /mnt/nvme1/qualified
```

The survivor must verify, the target must be empty/unmounted, and the replacement
must be a different physical disk. The command preserves state and budget,
updates the generated mount unit, and never overwrites an existing image.

CPU checks: `python3 -m unittest discover -s experiments/lora -p test_qualified.py`
and the same command with `python3 -O`. Run the complete Python suite with the
pinned venv to include the real Torch optimizer/RNG checks. These checks do not
claim that the GPU rehearsal, endurance, reboot, full-filesystem, disk-restore or
VM power-cut qualifications have run. No new dependency is required for the
coordinator; VM qualification additionally uses the host's libvirt tools.
