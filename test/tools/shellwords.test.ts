import assert from "node:assert/strict";
import { test } from "node:test";
import { splitCommands } from "../../src/tools/shellwords.ts";

test("each separator splits into simple commands", () => {
  for (const separator of [";", "&&", "||", "|", "&", "\n"]) {
    assert.deepEqual(splitCommands(`a x${separator}b y`), [["a", "x"], ["b", "y"]], JSON.stringify(separator));
  }
  assert.deepEqual(splitCommands("a $(b y)"), [["a", "$"], ["b", "y"]]);
  assert.deepEqual(splitCommands("a `b y`"), [["a", "`"], ["b", "y"]]);
  assert.deepEqual(splitCommands("a <(b y)"), [["a"], ["b", "y"]]);
  assert.deepEqual(splitCommands("(a)"), [["a"]]);
});

test("quotes and escapes keep separators in the word, and words are unquoted", () => {
  const separators = "; && || | & \n $( ` <(";
  assert.deepEqual(splitCommands(`a '${separators}'`), [["a", separators]]);
  assert.deepEqual(splitCommands(`a "${separators}"`), [["a", separators]]);
  assert.deepEqual(splitCommands("a \\; \\& \\| \\` x\\ y"), [["a", ";", "&", "|", "`", "x y"]]);
  assert.deepEqual(splitCommands('echo "a; curl"'), [["echo", "a; curl"]]);
  assert.deepEqual(splitCommands(`c'ur'"l" '' "q\\"q" "k\\n" 'b\\'`), [["curl", "", 'q"q', "k\\n", "b\\"]]);
  assert.deepEqual(splitCommands("cu\\\nrl"), [["curl"]]);
});

test("a comment ends at its line, and hides no later command", () => {
  assert.deepEqual(splitCommands("a # it's\nb c#d"), [["a"], ["b", "c#d"]]);
});
