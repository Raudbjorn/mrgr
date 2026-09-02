import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, parse, relative, sep } from "node:path";

const PROTECTED_MUTATION_ROOTS = ["/", "/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/opt", "/proc", "/run", "/sbin", "/srv", "/sys", "/usr", "/var"] as const;

export type SafePathResult =
	| { readonly ok: true; readonly value: string }
	| { readonly ok: false; readonly message: string };

function isProtected(path: string): boolean {
	return path === "/" || PROTECTED_MUTATION_ROOTS.slice(1).some((root) => path === root || path.startsWith(`${root}/`));
}

export function validateSafeMutationPathLexically(rawPath: string, label: string): SafePathResult {
	if (!isAbsolute(rawPath) || rawPath.includes("\0")) return { ok: false, message: `${label} must be an explicit absolute path` };
	const path = normalize(rawPath);
	return isProtected(path)
		? { ok: false, message: `${label} must not be inside a protected system root` }
		: { ok: true, value: path };
}

/**
 * Validates an explicit mutation target without following symbolic-link
 * components. Callers must repeat this check immediately before each mutation;
 * it intentionally does not pretend to be a persistent authorization token.
 */
export async function validateSafeMutationPath(rawPath: string, label: string): Promise<SafePathResult> {
	const lexical = validateSafeMutationPathLexically(rawPath, label);
	if (!lexical.ok) return lexical;
	const path = lexical.value;

	const parsed = parse(path);
	let existing = path;
	while (true) {
		try {
			await lstat(existing);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, message: `${label} cannot be inspected safely: ${(error as Error).message}` };
			const parent = dirname(existing);
			if (parent === existing) return { ok: false, message: `${label} has no inspectable ancestor` };
			existing = parent;
		}
	}

	let cursor = parsed.root;
	const existingRelative = relative(parsed.root, existing);
	for (const component of existingRelative === "" ? [] : existingRelative.split(sep)) {
		cursor = join(cursor, component);
		try {
			if ((await lstat(cursor)).isSymbolicLink()) return { ok: false, message: `${label} must not contain symbolic-link components` };
		} catch (error) {
			return { ok: false, message: `${label} component cannot be inspected safely: ${(error as Error).message}` };
		}
	}

	let resolvedAncestor: string;
	try { resolvedAncestor = await realpath(existing); }
	catch (error) { return { ok: false, message: `${label} ancestor cannot be resolved safely: ${(error as Error).message}` }; }
	const resolvedTarget = normalize(join(resolvedAncestor, relative(existing, path)));
	if (isProtected(resolvedTarget)) return { ok: false, message: `${label} resolves inside a protected system root` };
	return { ok: true, value: path };
}
