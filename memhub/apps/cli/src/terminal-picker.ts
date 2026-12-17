import readline from "node:readline";
import {
  createTerminalPrompter,
  parseSelection,
  type WizardPrompter,
} from "./init-wizard.js";

export function canonicalClientId(hostId: string): string {
  if (
    hostId === "deepseek-harness" ||
    hostId.startsWith("deepseek-harness:")
  ) {
    return "deepseek-harness";
  }
  if (hostId === "antigravity-cli") {
    return "antigravity";
  }
  return hostId;
}

export interface CheckboxOption {
  value: string;
  label: string;
  groupKey: string;
  hint?: string;
  checked: boolean;
}

export interface CheckboxState {
  options: CheckboxOption[];
  cursor: number;
  warning: string | null;
  maxGroups: number | null;
  lockedGroups: ReadonlySet<string>;
}

export function usedCheckboxGroups(state: Pick<CheckboxState, "options" | "lockedGroups">): Set<string> {
  const groups = new Set<string>(state.lockedGroups);
  for (const option of state.options) {
    if (option.checked) {
      groups.add(option.groupKey);
    }
  }
  return groups;
}

export function applyCheckboxAction(
  state: CheckboxState,
  action: "up" | "down" | "toggle" | "toggle_all",
): CheckboxState {
  const count = state.options.length;
  if (count === 0) return state;

  if (action === "up") {
    return {
      ...state,
      cursor: (state.cursor - 1 + count) % count,
      warning: null,
    };
  }
  if (action === "down") {
    return {
      ...state,
      cursor: (state.cursor + 1) % count,
      warning: null,
    };
  }
  if (action === "toggle") {
    const target = state.options[state.cursor];
    if (!target) return state;
    if (target.checked) {
      return {
        ...state,
        options: state.options.map((item, idx) =>
          idx === state.cursor ? { ...item, checked: false } : item,
        ),
        warning: null,
      };
    }
    const groups = usedCheckboxGroups(state);
    if (
      state.maxGroups !== null &&
      !groups.has(target.groupKey) &&
      groups.size >= state.maxGroups
    ) {
      return {
        ...state,
        warning: `已达当前套餐上限（${groups.size}/${state.maxGroups}），请先按空格取消一个已选项，或升级套餐`,
      };
    }
    return {
      ...state,
      options: state.options.map((item, idx) =>
        idx === state.cursor ? { ...item, checked: true } : item,
      ),
      warning: null,
    };
  }

  // toggle_all
  const anyUncheckedSelectable = (() => {
    const groups = usedCheckboxGroups(state);
    return state.options.some((item) => {
      if (item.checked) return false;
      return (
        state.maxGroups === null ||
        groups.has(item.groupKey) ||
        groups.size < state.maxGroups
      );
    });
  })();

  if (!anyUncheckedSelectable) {
    return {
      ...state,
      options: state.options.map((item) => ({ ...item, checked: false })),
      warning: null,
    };
  }

  const nextGroups = new Set<string>(state.lockedGroups);
  let capped = false;
  const nextOptions = state.options.map((item) => {
    if (item.checked) {
      nextGroups.add(item.groupKey);
      return item;
    }
    if (
      state.maxGroups === null ||
      nextGroups.has(item.groupKey) ||
      nextGroups.size < state.maxGroups
    ) {
      nextGroups.add(item.groupKey);
      return { ...item, checked: true };
    }
    capped = true;
    return item;
  });
  return {
    ...state,
    options: nextOptions,
    warning:
      capped && state.maxGroups !== null
        ? `已按当前套餐上限选中前 ${state.maxGroups} 个名额`
        : null,
  };
}

export interface RadioOption<T> {
  value: T;
  label: string;
  hint?: string;
  shortcuts?: string[];
}

export interface RadioState<T> {
  options: readonly RadioOption<T>[];
  cursor: number;
}

export function applyRadioAction<T>(
  state: RadioState<T>,
  action: "up" | "down",
): RadioState<T> {
  const count = state.options.length;
  if (count === 0) return state;
  return {
    ...state,
    cursor:
      action === "up"
        ? (state.cursor - 1 + count) % count
        : (state.cursor + 1) % count,
  };
}

export type CheckboxPickerResult =
  | { cancelled: false; selectedValues: string[] }
  | { cancelled: true; selectedValues: [] };

export interface RawTerminalInput extends NodeJS.ReadableStream {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => this;
  resume: () => this;
  pause: () => this;
}

export interface RawTerminalOutput extends NodeJS.WritableStream {
  isTTY?: boolean;
}

function formatCheckboxLines(state: CheckboxState, title: string, subtitle?: string): string[] {
  const groups = usedCheckboxGroups(state);
  const quotaText =
    state.maxGroups === null
      ? `已选 ${groups.size} 个（当前套餐不限数量）`
      : `已选 ${groups.size} / ${state.maxGroups} 个名额`;
  const lines: string[] = [`${title}（${quotaText}）`];
  if (subtitle) lines.push(`  ${subtitle}`);
  for (let idx = 0; idx < state.options.length; idx += 1) {
    const opt = state.options[idx]!;
    const active = idx === state.cursor;
    const pointer = active ? "\x1b[36m❯\x1b[0m" : " ";
    const box = opt.checked ? "\x1b[32m[✓]\x1b[0m" : "[ ]";
    const label = active ? `\x1b[1m${opt.label}\x1b[0m` : opt.label;
    const hint = opt.hint ? ` \x1b[2m${opt.hint}\x1b[0m` : "";
    lines.push(`  ${pointer} ${box} ${label}${hint}`);
  }
  lines.push(
    state.warning
      ? `  \x1b[33m! ${state.warning}\x1b[0m`
      : "  \x1b[2m↑/↓ 移动  空格 选中/取消  a 全选/清空  回车 确认  Esc 取消\x1b[0m",
  );
  return lines;
}

function formatRadioLines<T>(state: RadioState<T>, title: string): string[] {
  const lines: string[] = [title];
  for (let idx = 0; idx < state.options.length; idx += 1) {
    const opt = state.options[idx]!;
    const active = idx === state.cursor;
    const pointer = active ? "\x1b[36m❯\x1b[0m" : " ";
    const bullet = active ? "\x1b[36m●\x1b[0m" : "○";
    const label = active ? `\x1b[1m${opt.label}\x1b[0m` : opt.label;
    const hint = opt.hint ? ` \x1b[2m${opt.hint}\x1b[0m` : "";
    lines.push(`  ${pointer} ${bullet} ${idx + 1}) ${label}${hint}`);
  }
  lines.push("  \x1b[2m↑/↓ 移动  回车 确认（也可直接按数字键 1/2/3）\x1b[0m");
  return lines;
}

function clearRenderedLines(output: RawTerminalOutput, lineCount: number): void {
  if (lineCount <= 0) return;
  if (lineCount > 1) {
    output.write(`\x1b[${lineCount - 1}A`);
  }
  output.write("\r\x1b[J");
}

function renderLines(output: RawTerminalOutput, prevCount: number, lines: string[]): number {
  if (prevCount > 0) {
    clearRenderedLines(output, prevCount);
  }
  output.write(lines.join("\n"));
  return lines.length;
}

async function runRawCheckboxLoop(
  initial: CheckboxState,
  title: string,
  subtitle: string | undefined,
  input: RawTerminalInput,
  output: RawTerminalOutput,
): Promise<CheckboxPickerResult> {
  readline.emitKeypressEvents(input);
  const wasRaw = input.isRaw;
  input.setRawMode?.(true);
  input.resume();
  output.write("\x1b[?25l");

  let state = initial;
  let rendered = renderLines(output, 0, formatCheckboxLines(state, title, subtitle));

  try {
    return await new Promise<CheckboxPickerResult>((resolve) => {
      const cleanup = () => {
        input.removeListener("keypress", onKeypress);
      };
      const finish = (result: CheckboxPickerResult) => {
        cleanup();
        clearRenderedLines(output, rendered);
        if (result.cancelled) {
          output.write(`${title}：已取消\n`);
        } else {
          const pickedLabels = state.options
            .filter((item) => item.checked)
            .map((item) => item.label);
          output.write(
            pickedLabels.length > 0
              ? `${title}：已选 ${pickedLabels.join("、")}\n`
              : `${title}：未选择任何客户端\n`,
          );
        }
        resolve(result);
      };
      const onKeypress = (_str: string, key: readline.Key) => {
        if (!key) return;
        if (key.ctrl && key.name === "c") {
          finish({ cancelled: true, selectedValues: [] });
          return;
        }
        if (key.name === "escape") {
          finish({ cancelled: true, selectedValues: [] });
          return;
        }
        if (key.name === "return" || key.name === "enter") {
          finish({
            cancelled: false,
            selectedValues: state.options.filter((o) => o.checked).map((o) => o.value),
          });
          return;
        }
        if (key.name === "up" || key.name === "k") {
          state = applyCheckboxAction(state, "up");
        } else if (key.name === "down" || key.name === "j") {
          state = applyCheckboxAction(state, "down");
        } else if (key.name === "space" || _str === " ") {
          state = applyCheckboxAction(state, "toggle");
        } else if (key.name === "a") {
          state = applyCheckboxAction(state, "toggle_all");
        } else {
          return;
        }
        rendered = renderLines(
          output,
          rendered,
          formatCheckboxLines(state, title, subtitle),
        );
      };
      input.on("keypress", onKeypress);
    });
  } finally {
    output.write("\x1b[?25h");
    input.setRawMode?.(Boolean(wasRaw));
    input.pause();
  }
}

async function runFallbackCheckbox(
  initial: CheckboxState,
  title: string,
  subtitle: string | undefined,
  prompter: WizardPrompter,
): Promise<CheckboxPickerResult> {
  const groups = usedCheckboxGroups(initial);
  const quotaText =
    initial.maxGroups === null
      ? `不限数量`
      : `最多 ${initial.maxGroups} 个名额，当前已占 ${groups.size}/${initial.maxGroups}`;
  prompter.write(`${title}（${quotaText}）：`);
  if (subtitle) prompter.write(`  ${subtitle}`);
  initial.options.forEach((opt, index) => {
    const mark = opt.checked ? "✓" : " ";
    const hint = opt.hint ? ` ${opt.hint}` : "";
    prompter.write(`  ${index + 1}) [${mark}] ${opt.label}${hint}`);
  });

  const defaultSelected = initial.options.filter((o) => o.checked).map((o) => o.value);
  for (;;) {
    let answer: string;
    try {
      answer = await prompter.ask(
        "输入要接入的编号（逗号分隔，回车确认当前勾选项，输入 0 取消）: ",
      );
    } catch {
      return { cancelled: true, selectedValues: [] };
    }
    const trimmed = answer.trim();
    if (trimmed === "") {
      return { cancelled: false, selectedValues: defaultSelected };
    }
    const indices = parseSelection(trimmed, initial.options.length);
    if (indices === null) {
      prompter.write("输入无法识别，请输入编号（如 1,2）、all 或 0。");
      continue;
    }
    if (indices.length === 0) {
      return { cancelled: true, selectedValues: [] };
    }
    const pickedOptions = indices.map((idx) => initial.options[idx]!);
    const nextGroups = new Set<string>(initial.lockedGroups);
    for (const opt of pickedOptions) nextGroups.add(opt.groupKey);
    if (initial.maxGroups !== null && nextGroups.size > initial.maxGroups) {
      prompter.write(
        `超出当前套餐上限（最多 ${initial.maxGroups} 个，当前选了 ${nextGroups.size} 个），请重新选择。`,
      );
      continue;
    }
    return {
      cancelled: false,
      selectedValues: pickedOptions.map((o) => o.value),
    };
  }
}

export async function runCheckboxPicker(options: {
  title: string;
  subtitle?: string;
  items: CheckboxOption[];
  maxGroups: number | null;
  lockedGroups?: ReadonlySet<string>;
  prompter?: WizardPrompter;
  input?: RawTerminalInput;
  output?: RawTerminalOutput;
}): Promise<CheckboxPickerResult> {
  const input = options.input ?? (process.stdin as RawTerminalInput);
  const output = options.output ?? (process.stdout as RawTerminalOutput);
  const initial: CheckboxState = {
    options: options.items.map((item) => ({ ...item })),
    cursor: 0,
    warning: null,
    maxGroups: options.maxGroups,
    lockedGroups: options.lockedGroups ?? new Set<string>(),
  };

  if (
    !options.prompter &&
    input.isTTY === true &&
    output.isTTY === true &&
    typeof input.setRawMode === "function"
  ) {
    return runRawCheckboxLoop(initial, options.title, options.subtitle, input, output);
  }
  const created = options.prompter ? null : await createTerminalPrompter();
  const prompter = options.prompter ?? (created as WizardPrompter);
  try {
    return await runFallbackCheckbox(initial, options.title, options.subtitle, prompter);
  } finally {
    created?.close();
  }
}

async function runRawRadioLoop<T>(
  initial: RadioState<T>,
  title: string,
  defaultIndex: number,
  input: RawTerminalInput,
  output: RawTerminalOutput,
): Promise<T> {
  readline.emitKeypressEvents(input);
  const wasRaw = input.isRaw;
  input.setRawMode?.(true);
  input.resume();
  output.write("\x1b[?25l");

  let state = initial;
  let rendered = renderLines(output, 0, formatRadioLines(state, title));

  try {
    return await new Promise<T>((resolve) => {
      const cleanup = () => {
        input.removeListener("keypress", onKeypress);
      };
      const finish = (index: number) => {
        cleanup();
        clearRenderedLines(output, rendered);
        const chosen = state.options[index] ?? state.options[defaultIndex]!;
        output.write(`${title}：${chosen.label}\n`);
        resolve(chosen.value);
      };
      const onKeypress = (str: string, key: readline.Key) => {
        if (!key) return;
        if ((key.ctrl && key.name === "c") || key.name === "escape") {
          finish(defaultIndex);
          return;
        }
        if (key.name === "return" || key.name === "enter") {
          finish(state.cursor);
          return;
        }
        if (key.name === "up" || key.name === "k") {
          state = applyRadioAction(state, "up");
          rendered = renderLines(output, rendered, formatRadioLines(state, title));
          return;
        }
        if (key.name === "down" || key.name === "j") {
          state = applyRadioAction(state, "down");
          rendered = renderLines(output, rendered, formatRadioLines(state, title));
          return;
        }
        const keyChar = (str || "").trim().toLowerCase();
        if (/^[1-9]$/.test(keyChar)) {
          const idx = Number(keyChar) - 1;
          if (idx >= 0 && idx < state.options.length) {
            finish(idx);
          }
          return;
        }
        const shortcutIdx = state.options.findIndex((opt) =>
          opt.shortcuts?.includes(keyChar),
        );
        if (shortcutIdx >= 0) {
          finish(shortcutIdx);
        }
      };
      input.on("keypress", onKeypress);
    });
  } finally {
    output.write("\x1b[?25h");
    input.setRawMode?.(Boolean(wasRaw));
    input.pause();
  }
}

async function runFallbackRadio<T>(
  initial: RadioState<T>,
  title: string,
  defaultIndex: number,
  prompter: WizardPrompter,
): Promise<T> {
  prompter.write(title);
  initial.options.forEach((opt, idx) => {
    const hint = opt.hint ? ` ${opt.hint}` : "";
    prompter.write(`  ${idx + 1}) ${opt.label}${hint}`);
  });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let answer: string;
    try {
      answer = await prompter.ask(`请选择 [1-${initial.options.length}，默认 ${defaultIndex + 1}]: `);
    } catch {
      return initial.options[defaultIndex]!.value;
    }
    const trimmed = answer.trim().toLowerCase();
    if (trimmed === "") {
      return initial.options[defaultIndex]!.value;
    }
    if (/^\d+$/.test(trimmed)) {
      const idx = Number(trimmed) - 1;
      if (idx >= 0 && idx < initial.options.length) {
        return initial.options[idx]!.value;
      }
    }
    const shortcutIdx = initial.options.findIndex((opt) =>
      opt.shortcuts?.includes(trimmed),
    );
    if (shortcutIdx >= 0) {
      return initial.options[shortcutIdx]!.value;
    }
    prompter.write(`请输入 1 到 ${initial.options.length} 之间的数字。`);
  }
  return initial.options[defaultIndex]!.value;
}

export async function runRadioPicker<T>(options: {
  title: string;
  items: readonly RadioOption<T>[];
  defaultIndex?: number;
  prompter?: WizardPrompter;
  input?: RawTerminalInput;
  output?: RawTerminalOutput;
}): Promise<T> {
  const defaultIndex = options.defaultIndex ?? 0;
  const input = options.input ?? (process.stdin as RawTerminalInput);
  const output = options.output ?? (process.stdout as RawTerminalOutput);
  const initial: RadioState<T> = {
    options: options.items,
    cursor: defaultIndex,
  };

  if (
    !options.prompter &&
    input.isTTY === true &&
    output.isTTY === true &&
    typeof input.setRawMode === "function"
  ) {
    return runRawRadioLoop(initial, options.title, defaultIndex, input, output);
  }
  const created = options.prompter ? null : await createTerminalPrompter();
  const prompter = options.prompter ?? (created as WizardPrompter);
  try {
    return await runFallbackRadio(initial, options.title, defaultIndex, prompter);
  } finally {
    created?.close();
  }
}
