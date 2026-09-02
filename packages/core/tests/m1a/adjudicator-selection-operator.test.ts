import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
	buildRuntimeCommands,
	evaluateWorkflowGate,
	loadOperatorPlan,
	planPairPreflight,
	readGgufMetadata,
	runBoundedCommand,
	validateModelEvidence,
	validateOperatorPlan,
	validateRuntimeBuildEvidence,
	validateSourceCheckoutEvidence,
} from "../../../../evidence/h0/adjudicator-selection/operator.js";
import { validateCampaignManifest } from "../../../../evidence/h0/adjudicator-selection/runner.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const PLAN_PATH = join(REPO_ROOT, "evidence/h0/adjudicator-selection/campaign-plan.json");
const TEMPLATE_PATH = join(REPO_ROOT, "evidence/h0/adjudicator-selection/manifest.compatibility.template.json");
const OPERATOR_PATH = join(REPO_ROOT, "evidence/h0/_adjudicator_selection_operator.ts");
const RUNBOOK_PATH = join(REPO_ROOT, "evidence/h0/adjudicator-selection/OPERATOR.md");
const PINNED_REPOSITORY = "https://github.com/Raudbjorn/ggml-llama.cpp";
const PINNED_COMMIT = "ca41ef399ad791c53e17c5bccc92aa5663287bf4";
const temporaryDirectories: string[] = [];

afterEach(async () => {
	for (const directory of temporaryDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("adjudicator operator plan", () => {
	it("expands the four ordered candidates into an explicit supported/conditional/skip matrix", async () => {
		const result = await loadOperatorPlan(PLAN_PATH);
		expect(result).toMatchObject({ ok: true });
		if (!result.ok) return;
		expect(result.value.runtime).toEqual({ repository: PINNED_REPOSITORY, commit: PINNED_COMMIT });
		expect(result.value.candidates.map((candidate) => [candidate.modelName, candidate.ggufQuant])).toEqual([
			["Qwen3-Coder-30B-A3B-Instruct-UD-Q3_K_XL", "Q3_K_XL"],
			["gpt-oss-20b", "Q4_K_M"],
			["bartowski/gemma-4-12B-it", "Q4_K_M"],
			["Qwen/Qwen3-14B-GGUF", "Q4_K_M"],
		]);
		expect(result.value.matrix).toHaveLength(12);
		for (const candidate of result.value.candidates) {
			const rows = result.value.matrix.filter((row) => row.candidateId === candidate.candidateId);
			expect(rows.map((row) => row.backend)).toEqual(["sycl", "vulkan", "openvino-stateless"]);
			expect(rows.slice(0, 2).every((row) => row.disposition === "supported-after-preflight")).toBe(true);
		}
		expect(result.value.matrix.filter((row) => row.backend === "openvino-stateless").map((row) => [row.candidateId, row.disposition])).toEqual([
			["incumbent-qwen3-coder-30b-a3b", "skip"],
			["gpt-oss-20b", "skip"],
			["gemma-4-12b", "conditional-after-preflight"],
			["qwen3-14b-official", "conditional-after-preflight"],
		]);
		expect(result.value.matrix.filter((row) => row.disposition === "skip").every((row) => row.reason.length > 0)).toBe(true);
		expect(result.value.cacheSequence).toEqual([
			{ phase: "primary", keyType: "q8_0", valueType: "f16" },
			{ phase: "turbo-1", keyType: "q8_0", valueType: "turbo4" },
			{ phase: "turbo-2", keyType: "q8_0", valueType: "turbo3" },
		]);
	});

	it("rejects a matrix with an implicit missing row or an unreasoned skip", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		const missing = { ...loaded.value, matrix: loaded.value.matrix.slice(1) };
		expect(validateOperatorPlan(missing)).toMatchObject({ ok: false, error: { kind: "operator-plan" } });
		const skipIndex = loaded.value.matrix.findIndex((row) => row.disposition === "skip");
		const matrix = loaded.value.matrix.map((row, index) => index === skipIndex ? { ...row, reason: "" } : row);
		expect(validateOperatorPlan({ ...loaded.value, matrix })).toMatchObject({ ok: false, error: { kind: "operator-plan" } });
	});

	it("checks the runner template repository pin and validates explicit skipped pairs", async () => {
		const template = JSON.parse(await readFile(TEMPLATE_PATH, "utf8")) as Record<string, unknown>;
		const pairs = template.pairs as Array<Record<string, unknown>>;
		const plan = await loadOperatorPlan(PLAN_PATH);
		if (!plan.ok) throw new Error(plan.error.message);
		expect(pairs.map((pair) => pair.pairId)).toEqual(plan.value.matrix.filter((row) => row.disposition !== "skip").map((row) => row.pairId));
		expect((template.skippedPairs as Array<Record<string, unknown>>).map((pair) => pair.pairId)).toEqual(plan.value.matrix.filter((row) => row.disposition === "skip").map((row) => row.pairId));
		const materialized = {
			...template,
			pairs: pairs.map((pair) => ({
				...pair,
				model: { ...(pair.model as Record<string, unknown>), sha256: "a".repeat(64) },
				runtime: { ...(pair.runtime as Record<string, unknown>), build: "verified-build-identity" },
			})),
		};
		const valid = validateCampaignManifest(materialized, false);
		expect(valid).toMatchObject({ ok: true });
		if (!valid.ok) return;
		expect(valid.value.skippedPairs).toHaveLength(2);
		expect((valid.value.skippedPairs ?? []).every((row) => row.reason.length > 0)).toBe(true);

		const wrongRepository = {
			...materialized,
			pairs: (materialized.pairs as Array<Record<string, unknown>>).map((pair, index) => index === 0
				? { ...pair, runtime: { ...(pair.runtime as Record<string, unknown>), repository: "https://example.invalid/fork" } }
				: pair),
		};
		expect(validateCampaignManifest(wrongRepository, false)).toMatchObject({ ok: false, error: { kind: "startup" } });
	});
});

describe("adjudicator operator workflow", () => {
	it("builds three isolated Release directories with one backend enabled per build", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		for (const backend of ["sycl", "vulkan", "openvino"] as const) {
			const result = buildRuntimeCommands(loaded.value, {
				sourceRepository: "/tmp/source checkout",
				buildRoot: "/tmp/build root",
				backend,
				jobs: 4,
			});
			expect(result).toMatchObject({ ok: true });
			if (!result.ok) continue;
			expect(result.value.buildDirectory).toBe(`/tmp/build root/${backend}-release-ca41ef399ad7`);
			expect(result.value.configure.executable).toBe("cmake");
			expect(result.value.configure.args).toContain("-DCMAKE_BUILD_TYPE=Release");
			expect(result.value.configure.args).toContain(`-DGGML_${backend === "openvino" ? "OPENVINO" : backend.toUpperCase()}=ON`);
			expect(result.value.configure.args.filter((argument) => /^-DGGML_(SYCL|VULKAN|OPENVINO)=ON$/.test(argument))).toHaveLength(1);
			expect(result.value.build.args).toEqual(expect.arrayContaining(["--parallel", "4", "--target", "llama-server", "llama-cli", "llama-bench", "llama-tokenize", "llama-gguf"]));
		}
	});

	it("constructs operation, isolated-server, tokenizer-depth, and benchmark preflights with primary cache types", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		const result = planPairPreflight(loaded.value, {
			pairId: "gemma-4-12b-openvino-stateless",
			modelPath: "/tmp/models with spaces/gemma.gguf",
			cliBinary: "/tmp/openvino build/bin/llama-cli",
			serverBinary: "/tmp/openvino build/bin/llama-server",
			benchBinary: "/tmp/openvino build/bin/llama-bench",
			endpoint: "http://127.0.0.1:18089",
			contextTokens: 16_384,
			productionPromptDepth: 12_345,
		});
		expect(result).toMatchObject({ ok: true });
		if (!result.ok) return;
		expect(result.value.operation.env).toMatchObject({ GGML_OPENVINO_DEVICE: "GPU", GGML_OPENVINO_STATEFUL_EXECUTION: "0" });
		expect(result.value.server.executable).toBe("/tmp/openvino build/bin/llama-server");
		expect(result.value.server.args).toEqual(expect.arrayContaining(["--host", "127.0.0.1", "--port", "18089", "-ctk", "q8_0", "-ctv", "f16"]));
		expect(result.value.tokenDepthEndpoint).toBe("http://127.0.0.1:18089/v1/chat/completions/input_tokens");
		expect(result.value.benchmarks.map((entry) => entry.label)).toEqual(["production-pp", "pp512", "tg64-at-production-depth"]);
		expect(result.value.benchmarks[0]?.command.args).toEqual(expect.arrayContaining(["-p", "12345", "-n", "0"]));
		expect(result.value.benchmarks[2]?.command.args).toEqual(expect.arrayContaining(["-p", "0", "-n", "64", "-d", "12345"]));
		const turbo = planPairPreflight(loaded.value, {
			pairId: "gemma-4-12b-sycl",
			modelPath: "/tmp/gemma.gguf",
			cliBinary: "/tmp/sycl build/bin/llama-cli",
			serverBinary: "/tmp/sycl build/bin/llama-server",
			benchBinary: "/tmp/sycl build/bin/llama-bench",
			endpoint: "http://127.0.0.1:18085",
			contextTokens: 16_384,
			productionPromptDepth: 1_024,
			cache: { keyType: "q8_0", valueType: "turbo4" },
		});
		expect(turbo).toMatchObject({ ok: true });
		if (turbo.ok) expect(turbo.value.server.args).toEqual(expect.arrayContaining(["-ctk", "q8_0", "-ctv", "turbo4"]));
		expect(planPairPreflight(loaded.value, {
			pairId: "gemma-4-12b-sycl", modelPath: "/tmp/gemma.gguf", cliBinary: "/tmp/llama-cli", serverBinary: "/tmp/llama-server", benchBinary: "/tmp/llama-bench", endpoint: "http://127.0.0.1:18085", contextTokens: 16_384, productionPromptDepth: 1_024, cache: { keyType: "f16", valueType: "f16" },
		})).toMatchObject({ ok: false });
	});

	it("emits argv-only, nonprivileged build and preflight commands", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		const build = buildRuntimeCommands(loaded.value, { sourceRepository: "/tmp/source with spaces", buildRoot: "/tmp/build with spaces", backend: "sycl", jobs: 2 });
		if (!build.ok) throw new Error(build.error.message);
		const preflight = planPairPreflight(loaded.value, { pairId: "incumbent-qwen3-coder-30b-a3b-sycl", modelPath: "/tmp/model with spaces.gguf", cliBinary: "/tmp/build/bin/llama-cli", serverBinary: "/tmp/build/bin/llama-server", benchBinary: "/tmp/build/bin/llama-bench", endpoint: "http://127.0.0.1:18081", contextTokens: 8_192, productionPromptDepth: 1_024 });
		if (!preflight.ok) throw new Error(preflight.error.message);
		const commands = [...build.value.sourceChecks, build.value.configure, build.value.build, preflight.value.operation, preflight.value.server, ...preflight.value.benchmarks.map((entry) => entry.command)];
		expect(commands.every((command) => !["sudo", "systemctl"].includes(command.executable))).toBe(true);
		expect(commands.every((command) => !command.args.some((argument) => argument.startsWith("/usr/bin/llama-")))).toBe(true);
		expect(commands.every((command) => !(command as { shell?: unknown }).shell)).toBe(true);
		expect(planPairPreflight(loaded.value, { pairId: "incumbent-qwen3-coder-30b-a3b-sycl", modelPath: "/tmp/model.gguf", cliBinary: "/tmp/build/bin/llama-cli", serverBinary: "/usr/bin/llama-server", benchBinary: "/tmp/build/bin/llama-bench", endpoint: "http://127.0.0.1:18081", contextTokens: 8_192, productionPromptDepth: 1_024 })).toMatchObject({ ok: false });
	});

	it("checks in an executable operator and documents every evidence gate", async () => {
		expect((await stat(OPERATOR_PATH)).mode & 0o111).not.toBe(0);
		const runbook = await readFile(RUNBOOK_PATH, "utf8");
		for (const contract of ["compatibility-gate", "selection-aggregate", "stage-completion", "turbo4-completion", "input-token", "pp512", "tg64", "VmRSS", "VRAM"]) expect(runbook).toContain(contract);
	});

	it("fails closed on the wrong source origin/commit, a dirty checkout, or the wrong linked backend", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		const cleanSource = { origin: PINNED_REPOSITORY, head: PINNED_COMMIT, porcelain: "" };
		expect(validateSourceCheckoutEvidence(loaded.value, cleanSource)).toMatchObject({ ok: true });
		expect(validateSourceCheckoutEvidence(loaded.value, { ...cleanSource, origin: "https://example.invalid/fork" })).toMatchObject({ ok: false });
		expect(validateSourceCheckoutEvidence(loaded.value, { ...cleanSource, head: "0".repeat(40) })).toMatchObject({ ok: false });
		expect(validateSourceCheckoutEvidence(loaded.value, { ...cleanSource, porcelain: "?? untracked" })).toMatchObject({ ok: false });

		const syclBuild = {
			backend: "sycl" as const,
			buildDirectory: "/tmp/build root/sycl-release-ca41ef399ad7",
			cmakeCache: "CMAKE_BUILD_TYPE:STRING=Release\nGGML_SYCL:BOOL=ON\nGGML_VULKAN:BOOL=OFF\nGGML_OPENVINO:BOOL=OFF\n",
			buildMetadata: JSON.stringify({ source_sha: PINNED_COMMIT, build_mode: "default", sycl_device_arch: "" }),
			binaries: ["llama-server", "llama-cli", "llama-bench", "llama-tokenize", "llama-gguf"].map((name) => `/tmp/build root/sycl-release-ca41ef399ad7/bin/${name}`),
			versionOutput: "llama-server build 1 (ca41ef39)",
			linkedLibraries: "libsycl.so => /opt/intel/lib/libsycl.so\nlibze_loader.so => /usr/lib/libze_loader.so\n",
		};
		expect(validateRuntimeBuildEvidence(loaded.value, syclBuild)).toMatchObject({ ok: true });
		expect(validateRuntimeBuildEvidence(loaded.value, { ...syclBuild, buildMetadata: JSON.stringify({ source_sha: "0".repeat(40) }) })).toMatchObject({ ok: false });
		expect(validateRuntimeBuildEvidence(loaded.value, { ...syclBuild, cmakeCache: syclBuild.cmakeCache.replace("GGML_VULKAN:BOOL=OFF", "GGML_VULKAN:BOOL=ON") })).toMatchObject({ ok: false });
		expect(validateRuntimeBuildEvidence(loaded.value, { ...syclBuild, linkedLibraries: "libvulkan.so => /usr/lib/libvulkan.so\n" })).toMatchObject({ ok: false });
		expect(validateRuntimeBuildEvidence(loaded.value, { ...syclBuild, binaries: ["/usr/bin/llama-server", ...syclBuild.binaries.slice(1)] })).toMatchObject({ ok: false });
	});

	it("requires the model SHA, candidate identity, quant, and GGUF metadata fields to agree", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		const evidence = {
			candidateId: "gemma-4-12b",
			expectedSha256: "a".repeat(64),
			actualSha256: "a".repeat(64),
			metadataOutput: "general.name = bartowski/gemma-4-12B-it\ngeneral.architecture = gemma4\ngeneral.file_type = Q4_K_M\n",
		};
		expect(validateModelEvidence(loaded.value, evidence)).toMatchObject({ ok: true });
		expect(validateModelEvidence(loaded.value, { ...evidence, actualSha256: "b".repeat(64) })).toMatchObject({ ok: false });
		expect(validateModelEvidence(loaded.value, { ...evidence, metadataOutput: evidence.metadataOutput.replace("Q4_K_M", "Q5_K_M") })).toMatchObject({ ok: false });
		expect(validateModelEvidence(loaded.value, { ...evidence, metadataOutput: "general.file_type = Q4_K_M\n" })).toMatchObject({ ok: false });
	});

	it("reads the bounded GGUF header values used for exact model identity", async () => {
		const directory = await mkdtemp(join(tmpdir(), "gguf metadata with spaces "));
		temporaryDirectories.push(directory);
		const path = join(directory, "gemma exact.gguf");
		const chunks: Buffer[] = [];
		const u32 = (value: number): void => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); chunks.push(bytes); };
		const u64 = (value: number): void => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); chunks.push(bytes); };
		const string = (value: string): void => { const bytes = Buffer.from(value); u64(bytes.length); chunks.push(bytes); };
		chunks.push(Buffer.from("GGUF"));
		u32(3);
		u64(0);
		u64(3);
		string("general.name"); u32(8); string("bartowski/gemma-4-12B-it");
		string("general.architecture"); u32(8); string("gemma4");
		string("general.file_type"); u32(4); u32(15);
		await writeFile(path, Buffer.concat(chunks));

		expect(await readGgufMetadata(path)).toEqual({ ok: true, value: { version: 3, generalName: "bartowski/gemma-4-12B-it", architecture: "gemma4", fileType: 15 } });
		await writeFile(path, Buffer.from("GGUF"));
		expect(await readGgufMetadata(path)).toMatchObject({ ok: false, error: { kind: "process" } });
	});

	it("gates quality behind compatibility and TurboQuant behind winner selection and ordered full-quality runs", async () => {
		const loaded = await loadOperatorPlan(PLAN_PATH);
		if (!loaded.ok) throw new Error(loaded.error.message);
		expect(evaluateWorkflowGate(loaded.value, { requestedPhase: "quality", compatibilityPassed: false, primaryQualityComplete: false, winnerSelected: false, turbo4QualityComplete: false })).toMatchObject({ ok: false });
		expect(evaluateWorkflowGate(loaded.value, { requestedPhase: "quality", compatibilityPassed: true, primaryQualityComplete: false, winnerSelected: false, turbo4QualityComplete: false })).toMatchObject({ ok: true, value: { cache: { keyType: "q8_0", valueType: "f16" } } });
		expect(evaluateWorkflowGate(loaded.value, { requestedPhase: "turbo4", compatibilityPassed: true, primaryQualityComplete: true, winnerSelected: false, turbo4QualityComplete: false })).toMatchObject({ ok: false });
		expect(evaluateWorkflowGate(loaded.value, { requestedPhase: "turbo4", compatibilityPassed: true, primaryQualityComplete: true, winnerSelected: true, turbo4QualityComplete: false })).toMatchObject({ ok: true, value: { cache: { keyType: "q8_0", valueType: "turbo4" } } });
		expect(evaluateWorkflowGate(loaded.value, { requestedPhase: "turbo3", compatibilityPassed: true, primaryQualityComplete: true, winnerSelected: true, turbo4QualityComplete: false })).toMatchObject({ ok: false });
		expect(evaluateWorkflowGate(loaded.value, { requestedPhase: "turbo3", compatibilityPassed: true, primaryQualityComplete: true, winnerSelected: true, turbo4QualityComplete: true })).toMatchObject({ ok: true, value: { cache: { keyType: "q8_0", valueType: "turbo3" } } });
	});

	it("passes paths and metacharacters as literal argv and returns bounded timeout failures", async () => {
		const directory = await mkdtemp(join(tmpdir(), "operator argv with spaces "));
		temporaryDirectories.push(directory);
		const executable = join(directory, "capture argv.mjs");
		const output = join(directory, "argv.json");
		const marker = join(directory, "must-not-exist");
		await writeFile(executable, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));\n`);
		await chmod(executable, 0o700);
		const literal = `$(touch ${marker})`;
		const result = await runBoundedCommand({ executable, args: [output, "path with spaces", literal] }, { timeoutMs: 2_000, maximumOutputBytes: 1_024 });
		expect(result).toMatchObject({ ok: true });
		expect(JSON.parse(await readFile(output, "utf8"))).toEqual(["path with spaces", literal]);
		await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });

		const timeout = await runBoundedCommand({ executable: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] }, { timeoutMs: 25, maximumOutputBytes: 1_024 });
		expect(timeout).toMatchObject({ ok: false, error: { kind: "timeout" } });
	});
});
