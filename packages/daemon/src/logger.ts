// Where the app's log lines go. Lines never carry tokens, the client registration, or outbox `to`/`text`.
export type Logger = { info(line: string): void; error(line: string): void };

/** The production logger: timestamped lines on stdout and stderr (the LaunchAgent's log files). */
export const consoleLogger: Logger = {
  info: (line) => console.log(`${stamp()} ${line}`),
  error: (line) => console.error(`${stamp()} ${line}`),
};

function stamp(): string {
  return new Date().toISOString();
}
