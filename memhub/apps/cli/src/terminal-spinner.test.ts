import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withSpinner } from "./terminal-spinner.js";

let prevTerm: string | undefined;

beforeEach(() => {
  prevTerm = process.env.TERM;
  process.env.TERM = "xterm-256color";
});

afterEach(() => {
  if (prevTerm === undefined) delete process.env.TERM;
  else process.env.TERM = prevTerm;
});

function createMockStream(isTTY: boolean) {
  const chunks: string[] = [];
  return {
    isTTY,
    chunks,
    output: () => chunks.join(""),
    write(chunk: string | Uint8Array): boolean {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    },
  };
}

describe("withSpinner", () => {
  it("renders frames with elapsed seconds on a TTY stream and clears on resolve", async () => {
    const stream = createMockStream(true);
    let clock = 10_000;
    const result = await withSpinner(
      "正在等待测试任务...",
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        clock += 2_500;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return "ok";
      },
      {
        stream,
        delayMs: 10,
        intervalMs: 25,
        now: () => clock,
      },
    );

    expect(result).toBe("ok");
    const out = stream.output();
    expect(out).toContain("正在等待测试任务...");
    expect(out).toContain(" (2s)");
    expect(out.endsWith("\r\x1b[2K")).toBe(true);
  });

  it("clears the spinner line and rethrows when the task rejects", async () => {
    const stream = createMockStream(true);
    await expect(
      withSpinner(
        "正在执行失败任务...",
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 45));
          throw new Error("boom");
        },
        {
          stream,
          delayMs: 5,
          intervalMs: 20,
        },
      ),
    ).rejects.toThrow("boom");

    const out = stream.output();
    expect(out).toContain("正在执行失败任务...");
    expect(out.endsWith("\r\x1b[2K")).toBe(true);
  });

  it("stays silent on non-TTY streams, TERM=dumb, enabled=false, or fast tasks", async () => {
    const nonTty = createMockStream(false);
    await withSpinner("non-tty", async () => "a", { stream: nonTty, delayMs: 0 });
    expect(nonTty.output()).toBe("");

    const disabled = createMockStream(true);
    await withSpinner("disabled", async () => "b", {
      stream: disabled,
      enabled: false,
      delayMs: 0,
    });
    expect(disabled.output()).toBe("");

    const fast = createMockStream(true);
    await withSpinner("fast", async () => "c", { stream: fast, delayMs: 200 });
    expect(fast.output()).toBe("");

    const prevTerm = process.env.TERM;
    process.env.TERM = "dumb";
    try {
      const dumb = createMockStream(true);
      await withSpinner("dumb", async () => "d", { stream: dumb, delayMs: 0 });
      expect(dumb.output()).toBe("");
    } finally {
      if (prevTerm === undefined) delete process.env.TERM;
      else process.env.TERM = prevTerm;
    }
  });
});
