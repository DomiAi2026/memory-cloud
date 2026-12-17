const BRAILLE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const ASCII_FRAMES = ["|", "/", "-", "\\"] as const;

export interface SpinnerOptions {
  enabled?: boolean;
  stream?: Pick<NodeJS.WriteStream, "isTTY" | "write">;
  intervalMs?: number;
  delayMs?: number;
  now?: () => number;
}

function selectFrames(): readonly string[] {
  if (process.platform === "darwin" || process.platform === "win32") {
    return BRAILLE_FRAMES;
  }
  const locale =
    process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || "";
  return /utf-?8/i.test(locale) ? BRAILLE_FRAMES : ASCII_FRAMES;
}

/**
 * Run an asynchronous task with an animated stderr spinner when running on an interactive TTY.
 */
export async function withSpinner<T>(
  label: string,
  task: () => Promise<T>,
  options?: SpinnerOptions,
): Promise<T> {
  const stream = options?.stream ?? process.stderr;
  const active =
    options?.enabled !== false &&
    Boolean(stream?.isTTY) &&
    process.env.TERM !== "dumb";

  if (!active) {
    return await task();
  }

  const delayMs = Math.max(0, options?.delayMs ?? 120);
  const intervalMs = Math.max(20, options?.intervalMs ?? 100);
  const now = options?.now ?? Date.now;
  const frames = selectFrames();
  const startedAt = now();

  let frameIndex = 0;
  let rendered = false;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;

  const paint = (): void => {
    rendered = true;
    const frame = frames[frameIndex % frames.length] ?? "|";
    frameIndex += 1;
    const elapsedSeconds = Math.floor(Math.max(0, now() - startedAt) / 1000);
    const suffix = elapsedSeconds >= 2 ? ` (${elapsedSeconds}s)` : "";
    stream.write(`\r\x1b[2K  ${frame} ${label}${suffix}`);
  };

  let delayTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    delayTimer = null;
    paint();
    intervalTimer = setInterval(paint, intervalMs);
    intervalTimer.unref?.();
  }, delayMs);
  delayTimer.unref?.();

  try {
    return await task();
  } finally {
    if (delayTimer !== null) {
      clearTimeout(delayTimer);
      delayTimer = null;
    }
    if (intervalTimer !== null) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    if (rendered) {
      stream.write("\r\x1b[2K");
    }
  }
}
