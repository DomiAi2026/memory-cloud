/** A command as `sh` (or Windows `CreateProcess` / `cmd /d /s /c` argv) reads it:
 * words after quote removal, `;` as a word of its own on POSIX, and the script
 * of `sh -c` or `cmd [/d] [/s] /c` read one level down between markers. Two
 * spellings that run identically give equal lists. Null when the text cannot be
 * read as a whole. */
export function shellWords(command: string): string[] | null {
  if (isWindowsCommandLine(command)) {
    const cmdWrapped = unwrapWindowsCmd(command);
    if (cmdWrapped !== null) return cmdWrapped;
    if (
      /^(?:"cmd(?:\.exe)?"|cmd(?:\.exe)?)\s+(?:\/[a-z]\s+)*\/c(?:\s|$)/i.test(
        command.trimStart(),
      )
    ) {
      return null;
    }
    return splitWindowsArgv(command);
  }
  const words = splitPosix(command);
  if (words === null) return null;
  if (words.length >= 3 && words[0] === "sh" && words[1] === "-c") {
    const script = shellWords(words[2] as string);
    if (script === null) return null;
    return ["sh", "-c", "(", ...script, ")", ...words.slice(3)];
  }
  return words;
}

export function sameShellCommand(left: string, right: string): boolean {
  const a = shellWords(left);
  const b = shellWords(right);
  return (
    a !== null &&
    b !== null &&
    a.length === b.length &&
    a.every((word, index) => word === b[index])
  );
}

const CMD_WRAPPER_RE =
  /^\s*(?:"cmd(?:\.exe)?"|cmd(?:\.exe)?)\s+((?:\/[A-Za-z]+\s+)*\/c)(?:\s+([\s\S]*))?$/i;

function isWindowsCommandLine(command: string): boolean {
  const trimmed = command.trimStart();
  if (/^(?:'sh'|"sh"|sh)\s+-c(?:\s|$)/.test(trimmed)) return false;
  return (
    CMD_WRAPPER_RE.test(trimmed) ||
    /^["']?[A-Za-z]:[\\/]/.test(trimmed) ||
    /^["']?\\\\/.test(trimmed) ||
    /\.exe(?:["'\s]|$)/i.test(trimmed) ||
    /\.cmd(?:["'\s]|$)/i.test(trimmed) ||
    /--(?:inject|sync-notify|capture)-config(?:\s|$)/.test(trimmed)
  );
}

function splitCmdStatements(script: string): string[] | null {
  const statements: string[] = [];
  let inQuotes = false;
  let start = 0;
  for (let index = 0; index < script.length; index += 1) {
    const char = script[index];
    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && char === "&" && script[index + 1] === "&") {
      const part = script.slice(start, index).trim();
      if (!part) return null;
      statements.push(part);
      index += 1;
      start = index + 1;
    }
  }
  if (inQuotes) return null;
  const tail = script.slice(start).trim();
  if (!tail) return null;
  statements.push(tail);
  return statements;
}

function unwrapWindowsCmd(command: string): string[] | null {
  const match = command.match(CMD_WRAPPER_RE);
  if (!match) return null;
  const flags = match[1]
    .trim()
    .split(/\s+/)
    .map((flag) => flag.toLowerCase());
  const rawRest = (match[2] ?? "").trim();
  if (!rawRest) return null;

  let inner = rawRest;
  if (rawRest.startsWith('"') && rawRest.endsWith('"') && rawRest.length >= 2) {
    const singleQuoted = splitWindowsArgv(rawRest);
    if (
      singleQuoted !== null &&
      singleQuoted.length === 1 &&
      rawRest.includes('\\"')
    ) {
      inner = singleQuoted[0];
    } else {
      inner = rawRest.slice(1, -1);
    }
  }
  inner = inner.replaceAll("%%", "%");
  const statements = splitCmdStatements(inner);
  if (statements === null) return null;

  const innerWords: string[] = [];
  for (let i = 0; i < statements.length; i += 1) {
    if (i > 0) innerWords.push("&&");
    const statement = statements[i];
    const parsed = CMD_WRAPPER_RE.test(statement)
      ? unwrapWindowsCmd(statement)
      : splitWindowsArgv(statement);
    if (parsed === null) return null;
    innerWords.push(...parsed);
  }
  return ["cmd", ...flags, "(", ...innerWords, ")"];
}

/** Tokenize a Windows `CommandLineToArgvW` command line, preserving backslashes. */
function splitWindowsArgv(text: string): string[] | null {
  const words: string[] = [];
  let index = 0;
  const len = text.length;
  while (index < len) {
    while (index < len && (text[index] === " " || text[index] === "\t")) {
      index += 1;
    }
    if (index >= len) break;
    let word = "";
    let inQuotes = false;
    while (index < len) {
      const char = text[index] as string;
      if (!inQuotes && (char === " " || char === "\t")) {
        break;
      }
      if (char === "\\") {
        let backslashes = 0;
        while (index < len && text[index] === "\\") {
          backslashes += 1;
          index += 1;
        }
        if (index < len && text[index] === '"') {
          word += "\\".repeat(Math.floor(backslashes / 2));
          if (backslashes % 2 === 1) {
            word += '"';
          } else {
            inQuotes = !inQuotes;
          }
          index += 1;
        } else {
          word += "\\".repeat(backslashes);
        }
        continue;
      }
      if (char === '"') {
        if (inQuotes && text[index + 1] === '"') {
          word += '"';
          index += 2;
        } else {
          inQuotes = !inQuotes;
          index += 1;
        }
        continue;
      }
      word += char;
      index += 1;
    }
    if (inQuotes) return null;
    words.push(word);
  }
  return words;
}

function splitPosix(text: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  const end = () => {
    if (started) words.push(word);
    word = "";
    started = false;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\" && '$`"\\\n'.includes(text[index + 1] ?? "")) {
        index += 1;
        if (text[index] !== "\n") word += text[index];
      } else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (char === "\\") {
      index += 1;
      if (index >= text.length) return null;
      if (text[index] !== "\n") {
        word += text[index];
        started = true;
      }
    } else if (char === " " || char === "\t" || char === "\n") end();
    else if (char === ";") {
      end();
      words.push(";");
    } else {
      word += char;
      started = true;
    }
  }
  if (quote !== null) return null;
  end();
  return words;
}
