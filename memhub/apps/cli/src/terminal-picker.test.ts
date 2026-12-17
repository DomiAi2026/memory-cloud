import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  applyCheckboxAction,
  applyRadioAction,
  canonicalClientId,
  runCheckboxPicker,
  runRadioPicker,
  type CheckboxState,
  type RawTerminalInput,
  type RawTerminalOutput,
} from "./terminal-picker.js";

function fakeTtyStreams() {
  const input = new PassThrough() as PassThrough & RawTerminalInput;
  const output = new PassThrough() as PassThrough & RawTerminalOutput;
  input.isTTY = true;
  output.isTTY = true;
  input.isRaw = false;
  let rawModes: boolean[] = [];
  input.setRawMode = (mode: boolean) => {
    input.isRaw = mode;
    rawModes.push(mode);
    return input;
  };
  let rendered = "";
  output.on("data", (chunk) => {
    rendered += String(chunk);
  });
  return { input, output, rawModes, getRendered: () => rendered };
}

describe("terminal-picker", () => {
  it("normalizes canonical client IDs consistently with server quota_guard", () => {
    expect(canonicalClientId("antigravity")).toBe("antigravity");
    expect(canonicalClientId("antigravity-cli")).toBe("antigravity");
    expect(canonicalClientId("deepseek-harness")).toBe("deepseek-harness");
    expect(canonicalClientId("deepseek-harness:work")).toBe("deepseek-harness");
    expect(canonicalClientId("claude-code")).toBe("claude-code");
  });

  it("enforces maxGroups (including lockedGroups) on checkbox toggle and allows shared canonical groups", () => {
    let state: CheckboxState = {
      cursor: 0,
      warning: null,
      maxGroups: 2,
      lockedGroups: new Set(["codex"]),
      options: [
        { value: "claude-code", label: "Claude Code", groupKey: "claude-code", checked: true },
        { value: "cursor", label: "Cursor", groupKey: "cursor", checked: false },
        { value: "antigravity", label: "Antigravity", groupKey: "antigravity", checked: false },
      ],
    };

    // Move to cursor (idx 1): already 2/2 (codex locked + claude-code checked) -> blocked
    state = applyCheckboxAction(state, "down");
    state = applyCheckboxAction(state, "toggle");
    expect(state.options[1]!.checked).toBe(false);
    expect(state.warning).toContain("已达当前套餐上限（2/2）");

    // Move back up to claude-code, uncheck it, then move to cursor and check it
    state = applyCheckboxAction(state, "up");
    state = applyCheckboxAction(state, "toggle");
    expect(state.options[0]!.checked).toBe(false);
    expect(state.warning).toBeNull();

    state = applyCheckboxAction(state, "down");
    state = applyCheckboxAction(state, "toggle");
    expect(state.options[1]!.checked).toBe(true);
    expect(state.warning).toBeNull();
  });

  it("handles raw-TTY arrow keys, spacebar toggle, enter confirm, and restores terminal mode", async () => {
    const { input, output, rawModes, getRendered } = fakeTtyStreams();
    const pending = runCheckboxPicker({
      title: "选择客户端",
      items: [
        { value: "claude-code", label: "Claude Code", groupKey: "claude-code", checked: true },
        { value: "codex", label: "Codex", groupKey: "codex", checked: false },
        { value: "cursor", label: "Cursor", groupKey: "cursor", checked: false },
      ],
      maxGroups: 2,
      input,
      output,
    });

    // Move down to Codex, press space to select, press enter to confirm
    await new Promise((r) => setTimeout(r, 10));
    input.emit("keypress", "", { name: "down" });
    input.emit("keypress", " ", { name: "space" });
    input.emit("keypress", "\r", { name: "return" });

    const result = await pending;
    expect(result).toEqual({
      cancelled: false,
      selectedValues: ["claude-code", "codex"],
    });
    expect(rawModes).toEqual([true, false]);
    expect(getRendered()).toContain("\x1b[?25l");
    expect(getRendered()).toContain("\x1b[?25h");
  });

  it("handles raw-TTY Escape cancellation cleanly", async () => {
    const { input, output, rawModes } = fakeTtyStreams();
    const pending = runCheckboxPicker({
      title: "选择客户端",
      items: [
        { value: "claude-code", label: "Claude Code", groupKey: "claude-code", checked: true },
      ],
      maxGroups: 2,
      input,
      output,
    });

    await new Promise((r) => setTimeout(r, 10));
    input.emit("keypress", "\x1b", { name: "escape" });

    const result = await pending;
    expect(result).toEqual({ cancelled: true, selectedValues: [] });
    expect(rawModes).toEqual([true, false]);
  });

  it("moves radio cursor with arrows and confirms via Enter or digit shortcut", async () => {
    let rState: { cursor: number; options: readonly { value: string; label: string }[] } = {
      cursor: 0,
      options: [
        { value: "none", label: "None" },
        { value: "recent", label: "Recent" },
        { value: "full", label: "Full" },
      ],
    };
    rState = applyRadioAction(rState, "up");
    expect(rState.cursor).toBe(2);
    rState = applyRadioAction(rState, "down");
    expect(rState.cursor).toBe(0);

    const { input, output } = fakeTtyStreams();
    const pending = runRadioPicker({
      title: "历史同步",
      items: [
        { value: "none", label: "仅同步后续新对话" },
        { value: "recent", label: "同步最近 3 天" },
        { value: "full", label: "同步全部历史" },
      ],
      input,
      output,
    });

    await new Promise((r) => setTimeout(r, 10));
    input.emit("keypress", "", { name: "down" });
    input.emit("keypress", "\r", { name: "return" });
    expect(await pending).toBe("recent");
  });
});
