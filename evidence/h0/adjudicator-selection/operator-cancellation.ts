let controller: AbortController | null = null;
let activeQuiescence: Promise<void> = Promise.resolve();
let finishActive: (() => void) | null = null;

export interface OperatorCancellationScope {
	readonly signal: AbortSignal;
	readonly finish: () => void;
}

export function prepareOperatorCancellation(): AbortSignal {
	if (controller === null) controller = new AbortController();
	return controller.signal;
}

export function beginOperatorCancellationScope(): OperatorCancellationScope {
	const signal = prepareOperatorCancellation();
	let finished = false;
	activeQuiescence = new Promise<void>((resolve) => { finishActive = resolve; });
	return {
		signal,
		finish: () => {
			if (finished) return;
			finished = true;
			finishActive?.();
			finishActive = null;
			controller = null;
		},
	};
}

export function abortOperatorWork(reason: string): void {
	const signal = prepareOperatorCancellation();
	if (!signal.aborted) controller?.abort(new Error(reason));
}

export function currentOperatorAbortSignal(): AbortSignal | undefined {
	return controller?.signal;
}

export function operatorWorkIsAborted(): boolean {
	return controller?.signal.aborted === true;
}

export async function waitForOperatorQuiescence(): Promise<void> {
	await activeQuiescence;
}
