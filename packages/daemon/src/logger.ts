// Where the app's log lines go. Lines never carry tokens, the client registration, or outbox `to`/`text`.
export type Logger = { info(line: string): void; error(line: string): void };

/** The production logger: timestamped lines on the process's stdout and stderr (discarded when the LaunchAgent runs the app). */
export const consoleLogger: Logger = {
  info: (line) => console.log(`${stamp()} ${line}`),
  error: (line) => console.error(`${stamp()} ${line}`),
};

/** The line for a failed action: `<action> failed: <the thrown value's message>`. */
export function failureLine(action: string, error: unknown): string {
  return `${action} failed: ${error instanceof Error ? error.message : String(error)}`;
}

function stamp(): string {
  return new Date().toISOString();
}
