# Qualified, recoverable Ornith-9B development experiment — September 18

This is a new protocol. It does not reopen the September 15–17 experiments.
Implementation and CPU regression checks are not hardware qualification.
The scored experiment is prohibited until every required qualification passes
against the same frozen bundle. No finite test suite proves failures impossible.

## Scientific decision

Use exactly the 31 cases classified `verified` in the September 17 audit,
SHA-256 `59578efd4161a39b3661c69b9b28bc4af97f9032c562d4681d55f2617546a254`.
Recheck the original saved receipts offline. No new oracle calls, admission
repairs, acquisition, replacements, or subsequent cohort reduction are allowed.

The 24 connected repository/parent/content groups form four folds of six groups.
Sort groups by descending case count, then the seed-20260916 hash of sorted IDs.
Assign to the fold with fewest groups, fewest cases, then smallest index.
Held-out case counts are 10, 8, 7, and 6. Historical repository-root strata remain
descriptive; a fold need not contain all four cells.

Each fold starts from untouched revision
`489cb97981b8654bcfcf30ce1f94ed1b62e07b53`. Retain rank 8, alpha 16, q/v targets,
dropout .05, learning rate .0001, accumulation four, three epochs, 4096 training
tokens, and the final checkpoint. Trainable tensors, frozen weights, finite
gradients, exact reload, and measured one-GiB GPU headroom are mandatory checks.
Deterministic operations must be supported; warnings cannot waive this gate.

Retain prompt candidate order and the JSON candidate-ID interface. Choose the
passing training target with the smallest SHA-256 of `20260916:CANDIDATE_ID`, or
`halt` if none passes. Any oracle-passing candidate counts as success at scoring.
Use the pinned September 15 sampler, matched Q4_K_M base, no-thinking template,
and three paired repeats: 186 scheduled results. Keep first-displayed,
keep-ours, keep-theirs and candidate availability as descriptive baselines.

Average repeats within case, cases within lineage, then lineages equally.
Use exact rational arithmetic for decision thresholds; floats are display values
only. Preserve case-weighted, per-case, fold and stratum information.

- **Execution PASS:** all scheduled results and analysis are committed,
  integrity checks hold, and the ordinary inference service is restored.
- **Execution FAIL:** the run terminates without satisfying those conditions,
  including exhaustion of the active-time budget. Retain the cause.
- **Benefit PASS:** a complete valid run has selection gain strictly above .05
  and an incorrect-selection increase no greater than .02.
- **Benefit FAIL:** a complete valid run misses either threshold.

An interruption leaves a resumable lifecycle state. It does not create a benefit
verdict. No incomplete observations become a model-quality null. Benefit failure
does not prove LoRA can never help. This is development on inspected,
admission-selected data, not fresh confirmation.

## Qualification and budgets

Freeze the cohort, recipe, this protocol, source, checkpoint, tokenizer,
converter, server, Python environment and base installation, native library
dependencies and Intel OpenCL configuration into a checksummed recovery bundle.
Use an offline mount namespace with those runtime copies. Do not substitute an
editable whole-host package inventory for the execution environment.

Mandatory independent receipts:

1. CPU checks in ordinary and optimized Python, including real process kills,
   duplicate launch rejection, malformed responses and optimizer/RNG restoration.
2. Actual ENOSPC and EROFS faults in a disposable 16-MiB loop filesystem,
   followed by recovery of the previous committed transaction.
3. A complete unscored four-fold rehearsal within 18 charged hours, cumulative
   across interruptions. Rehearsal quality
   cannot decide readiness or change the recipe. Preserve its outputs separately.
4. Exact XPU resume from a saved optimizer update through the final checkpoint,
   compared with the uninterrupted rehearsal, including optimizer and RNG state.
5. Restore from each disk separately with the other hidden, including loading a
   saved adapter on the A770 in the frozen runtime.
6. A continuous 24-hour endurance session with real backward updates, checkpoint
   commits, reloads, server transitions and fresh paired inference requests. Reclaim only old
   endurance scratch after later cycles commit; preserve its receipts.
7. Persistent-service recovery across an actual host reboot.
8. Abrupt power cuts in an explicitly selected disposable libvirt VM at every
   transaction boundary, including after acknowledgement. Bind the SSH guest to
   the domain UUID and require the actual replica filesystem type. Never power
   off the experiment host for this test.

Allow at most 48 charged preflight hours and 24 charged experiment hours.
Accounting is prepaid and replicated: minute slices for work, a bounded two-hour
bundle-preparation reservation and five-minute cleanup reservations. This
deliberately overcounts unused portions; crashes cannot erase charges. Offline
downtime is uncharged after the reserved slice expires. A new directory cannot
reset the registered experiment or its ledger.

## Durability and recovery

Reserve two private ext4 images on distinct physical disks. Each contains the
complete recovery bundle and state. Size for measured assets, eight GiB of
bounded work/state allowance, 25% headroom, and filesystem overhead. Keep two GiB
free outside each image when provisioning. Do not delete existing data.

A transaction is acknowledged only after its files, manifest, rename and parent
directories are flushed and both replicas verify. Under the exclusive launch
lock, reclaim uncommitted staging files so interrupted copying cannot consume the
space needed for recovery. Preserve committed and damaged replicas as evidence.
Repair from a verified surviving copy; never accept
disagreement or corruption of both copies as success.

Commit initial training state and every optimizer update: adapter, AdamW state,
learning-rate position, data order/cursor, Python/NumPy/CPU/XPU RNG state, loss
history and input identity. Replay an interrupted accumulation group from the
last committed update. Do not restore an in-flight GPU instruction.

Commit requests before dispatch and raw responses before parsing. Completed
responses are never resampled. Unknown delivery may be replayed with identical
inputs and seed, retaining the failed attempt; exactly one result per scheduled
ID enters analysis. Malformed model answers remain scored failures.

The persistent systemd unit owns the GPU lease, cgroup cap, bounded restarts and
service restoration. Preserve primary and restoration errors separately. A
changed bundle cannot reuse qualification. Replace a failed disk from the
surviving transactions without changing registration or budget. Resume only
after both replicas are available again.

This contract covers the last committed state after process death, ordinary
power loss, or one physical disk failure, assuming compatible working hardware
and storage honoring flushes. It excludes simultaneous loss of both copies,
arbitrary corruption of all copies, and whole-host destruction.

## Entry points

Use `experiments/lora/qualified.py`; `--help` lists the commands. Operational
instructions are in `experiments/lora/README.md`. Handwritten receipts cannot
substitute for qualification. Hardware checks remain unqualified until their
actual executions produce successful receipts.
