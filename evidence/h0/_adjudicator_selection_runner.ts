#!/usr/bin/env tsx
import { pathToFileURL } from "node:url";

import { runCampaignPair } from "./adjudicator-selection/runner.js";

export interface CliIo {
	readonly stdout: (line: string) => void;
	readonly stderr: (line: string) => void;
}

const systemIo: CliIo = {
	stdout: (line) => process.stdout.write(`${line}\n`),
	stderr: (line) => process.stderr.write(`${line}\n`),
};

function usage(message: string): { readonly exitCode: 2; readonly message: string } {
	return { exitCode: 2, message };
}

function parseArguments(args: readonly string[]): { manifestPath: string; pairId: string; dryRun: boolean; allowNonLoopback: boolean; warmupEvidencePath?: string } | ReturnType<typeof usage> {
	let manifestPath: string | undefined;
	let pairId: string | undefined;
	let dryRun = false;
	let allowNonLoopback = false;
	let warmupEvidencePath: string | undefined;
	for (let index = 0; index < args.length; index += 1) {
		const argument = args[index]!;
		if (argument === "--manifest" || argument === "--pair" || argument === "--warmup-evidence") {
			const value = args[index + 1];
			if (value === undefined || value.startsWith("--")) return usage(`${argument} requires a value`);
			if (argument === "--manifest") manifestPath = value;
			else if (argument === "--pair") pairId = value;
			else warmupEvidencePath = value;
			index += 1;
		} else if (argument === "--dry-run") dryRun = true;
		else if (argument === "--allow-non-loopback") allowNonLoopback = true;
		else return usage(`unknown argument: ${argument}`);
	}
	if (manifestPath === undefined) return usage("--manifest is required");
	if (pairId === undefined) return usage("--pair is required");
	return { manifestPath, pairId, dryRun, allowNonLoopback, ...(warmupEvidencePath === undefined ? {} : { warmupEvidencePath }) };
}

export async function main(args: readonly string[], io: CliIo = systemIo): Promise<number> {
	const parsed = parseArguments(args);
	if ("exitCode" in parsed) {
		io.stderr(JSON.stringify({ kind: "usage", message: parsed.message }));
		return parsed.exitCode;
	}
	const result = await runCampaignPair(parsed);
	if (!result.ok) {
		io.stderr(JSON.stringify(result.error));
		return 1;
	}
	io.stdout(JSON.stringify(result.value));
	return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).then((exitCode) => { process.exitCode = exitCode; });
}
