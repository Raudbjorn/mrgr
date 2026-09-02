#!/usr/bin/env tsx
import { rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { aggregateCampaign, renderCampaignReport, stableAggregateJson } from "./adjudicator-selection/aggregate.js";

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

function parseArguments(args: readonly string[]): { readonly campaignRoot: string } | ReturnType<typeof usage> {
	let campaignRoot: string | undefined;
	for (let index = 0; index < args.length; index += 1) {
		const argument = args[index]!;
		if (argument !== "--campaign-root") return usage(`unknown argument: ${argument}`);
		const value = args[index + 1];
		if (value === undefined || value.startsWith("--")) return usage("--campaign-root requires a value");
		campaignRoot = value;
		index += 1;
	}
	if (campaignRoot === undefined) return usage("--campaign-root is required");
	return { campaignRoot };
}

async function atomicWrite(path: string, contents: string): Promise<void> {
	const temporary = `${path}.tmp-${process.pid}`;
	try {
		await writeFile(temporary, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
		await rename(temporary, path);
	} catch (error) {
		try { await unlink(temporary); } catch { /* No temporary file was created, or cleanup is already complete. */ }
		throw error;
	}
}

export async function main(args: readonly string[], io: CliIo = systemIo): Promise<number> {
	const parsed = parseArguments(args);
	if ("exitCode" in parsed) {
		io.stderr(JSON.stringify({ kind: "usage", message: parsed.message }));
		return parsed.exitCode;
	}
	const root = resolve(parsed.campaignRoot);
	let aggregate: Awaited<ReturnType<typeof aggregateCampaign>>;
	try {
		aggregate = await aggregateCampaign({ campaignRoot: root });
	} catch (error) {
		io.stderr(JSON.stringify({ kind: "startup", message: `unexpected aggregation failure: ${(error as Error).message}` }));
		return 1;
	}
	if (!aggregate.ok) {
		io.stderr(JSON.stringify(aggregate.error));
		return 1;
	}
	const jsonPath = join(root, "aggregate.json");
	const reportPath = join(root, "report.md");
	for (const path of [jsonPath, reportPath]) {
		const pathFromRoot = relative(root, path);
		if (pathFromRoot.startsWith("..") || isAbsolute(pathFromRoot)) {
			io.stderr(JSON.stringify({ kind: "startup", message: "output path escapes the campaign root" }));
			return 1;
		}
	}
	try {
		await atomicWrite(jsonPath, stableAggregateJson(aggregate.value));
		await atomicWrite(reportPath, renderCampaignReport(aggregate.value));
	} catch (error) {
		io.stderr(JSON.stringify({ kind: "startup", message: `could not write aggregate outputs: ${(error as Error).message}` }));
		return 1;
	}
	io.stdout(JSON.stringify({ winnerPairId: aggregate.value.selection.winnerPairId, stableHashSha256: aggregate.value.stableHashSha256, jsonPath, reportPath }));
	return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).then((exitCode) => { process.exitCode = exitCode; });
}
