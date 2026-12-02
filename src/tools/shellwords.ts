/** One simple command: its words, unquoted. */
export type SimpleCommand = string[];

/**
 * Splits shell command text into simple commands. It is not a shell: it expands nothing,
 * and a separator inside quotes does not split, not even `$(` or a backtick inside double
 * quotes. `(` and `)` also split, so that a substitution or a subshell leaves no
 * parenthesis on a command name. The `$` or the backtick that opens a substitution stays
 * on the word before the split, so that the outer command still shows it. An unquoted `#`
 * that starts a word is a comment to the end of its line.
 */
export function splitCommands(text: string): SimpleCommand[] {
  const commands: SimpleCommand[] = [];
  let words: string[] = [];
  /** The word being read; undefined between words, so that `""` is still a word. */
  let word: string | undefined;
  let inBackticks = false;
  const add = (chars: string): void => {
    word = (word ?? "") + chars;
  };
  const endWord = (): void => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  for (let at = 0; at < text.length; at++) {
    const char = text[at] as string;
    const next = text[at + 1];
    if (char === "\\") {
      // A backslash before a newline continues the line.
      if (next !== "\n") add(next ?? "\\");
      at++;
    } else if (char === "'") {
      const close = text.indexOf("'", at + 1);
      const end = close === -1 ? text.length : close;
      add(text.slice(at + 1, end));
      at = end;
    } else if (char === '"') {
      add("");
      for (at++; at < text.length && text[at] !== '"'; at++) {
        const inner = text[at] as string;
        const escaped = text[at + 1];
        if (inner === "\\" && escaped !== undefined && '$`"\\\n'.includes(escaped)) {
          if (escaped !== "\n") add(escaped);
          at++;
        } else {
          add(inner);
        }
      }
    } else if (char === " " || char === "\t") {
      endWord();
    } else if (char === "#" && word === undefined) {
      const newline = text.indexOf("\n", at);
      at = (newline === -1 ? text.length : newline) - 1;
    } else if ((char === "$" || char === "<") && next === "(") {
      if (char === "$") add("$");
      endCommand();
      at++;
    } else if (char === "`") {
      if (!inBackticks) add("`");
      inBackticks = !inBackticks;
      endCommand();
    } else if (";|&\n()".includes(char)) {
      // `&&` and `||` are two separators with an empty command between them.
      endCommand();
    } else {
      add(char);
    }
  }
  endCommand();
  return commands;
}
