import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { appendEvent } from "../../src/audit/log.ts";
import { gate, tripleDir } from "../../src/gate/gate.ts";
import { askInSlack, MAX_SHOWN, MAX_SUMMARY, type Click, type Message, type Slack } from "../../src/slack/ask.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TASK = { instance_id: "acme__widgets-1", test_patch: "" };
const BOSS = "UBOSS";
const TS = "111.222";

const sha = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

function diffOf(...added: string[]): Buffer {
  const lines = added.map((line) => `+${line}\n`).join("");
  return Buffer.from(
    `diff --git a/test/a.ts b/test/a.ts\n--- a/test/a.ts\n+++ b/test/a.ts\n@@ -1 +1,${added.length} @@\n-old\n${lines}`,
  );
}

/** A folder whose diff the gate holds for a human. */
async function pending(t: TestContext, diff: Buffer): Promise<string> {
  const out = mkdtempSync(join(tmpdir(), "o-slack-"));
  const before = process.env["O_APPROVAL_KEY_FILE"];
  writeFileSync(join(out, "key"), "a key for these tests only");
  process.env["O_APPROVAL_KEY_FILE"] = join(out, "key");
  t.after(() => {
    if (before === undefined) delete process.env["O_APPROVAL_KEY_FILE"];
    else process.env["O_APPROVAL_KEY_FILE"] = before;
    rmSync(out, { recursive: true, force: true });
  });
  const result = await gate(diff, TASK, { out, runId: "run-1", arm: "controlled", k: 1 });
  assert.equal(result.gate, "pending");
  return tripleDir(out, TASK.instance_id, "controlled", 1);
}

/** A Slack in memory. `during` runs once the message is posted. */
function fakeSlack(during: (click: (part: Partial<Click>) => void) => void, extra: Partial<Slack> = {}) {
  const seen = { posted: [] as Message[], updated: [] as Message[], told: [] as string[], closed: 0 };
  let handler: (click: Click) => void = () => assert.fail("no handler");
  const slack: Slack = {
    onClick: (next) => { handler = next; },
    post: async (message) => {
      seen.posted.push(message);
      setImmediate(() => during((part) => handler({ choice: "approve", user: BOSS, ts: TS, ...part })));
      return TS;
    },
    update: async (ts, message) => {
      assert.equal(ts, TS);
      seen.updated.push(message);
    },
    tell: async (user) => { seen.told.push(user); },
    close: async () => { seen.closed++; },
    ...extra,
  };
  return { seen, connect: async () => slack };
}

const read = (dir: string, name: string): any => JSON.parse(readFileSync(join(dir, name), "utf8"));
const events = (dir: string): any[] =>
  readFileSync(join(dir, "audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("approve: the exact diff is applied, and the log says who clicked", async (t) => {
  const diff = diffOf("new");
  const dir = await pending(t, diff);
  const { seen, connect } = fakeSlack((click) => click({}));
  const outcome = await askInSlack(dir, BOSS, connect);

  assert.equal(outcome.ok, true);
  const result = read(dir, "result.json");
  assert.deepEqual([result.gate, result.approver, result.model_patch], ["applied", "human", diff.toString("utf8")]);
  assert.deepEqual(events(dir).map(({ kind }) => kind), ["review", "approval", "apply"]);
  assert.deepEqual(events(dir)[1].data, { hash: sha(diff), approver: "human", by: `slack:${BOSS}` });

  const [message] = seen.posted;
  const sent = JSON.stringify(message);
  assert.match(sent, /It changed a file that checks that the program works \(a\.ts\)/);
  assert.ok(sent.includes(sha(diff).slice(0, 12)));
  assert.match(sent, /"action_id":"approve".*"action_id":"reject"/);
  assert.equal(seen.updated.length, 1);
  const after = JSON.stringify(seen.updated[0]);
  assert.match(after, /Approved and applied/);
  assert.doesNotMatch(after, /"type":"button"/);
  assert.equal(seen.closed, 1);
});

test("reject: nothing is applied, and a later approval is refused", async (t) => {
  const diff = diffOf("new");
  const dir = await pending(t, diff);
  const { seen, connect } = fakeSlack((click) => click({ choice: "reject" }));
  const outcome = await askInSlack(dir, BOSS, connect);

  assert.equal(outcome.ok, true);
  const result = read(dir, "result.json");
  assert.deepEqual([result.gate, result.model_patch, result.error], ["refused", "", `rejected by slack:${BOSS}`]);
  assert.ok(!existsSync(join(dir, "approval.json")));
  assert.deepEqual(events(dir).at(-1).data, { hash: sha(diff), reason: `rejected by slack:${BOSS}` });
  assert.match(JSON.stringify(seen.updated[0]), /Rejected/);
  await assert.rejects(askInSlack(dir, BOSS, connect), /refused, not pending/);
  assert.equal(seen.posted.length, 1);
});

test("a click of someone else, or on another message, decides nothing", async (t) => {
  const dir = await pending(t, diffOf("new"));
  let gateBefore = "";
  const { seen, connect } = fakeSlack((click) => {
    click({ user: "UOTHER" });
    click({ ts: "999.999" });
    setImmediate(() => {
      gateBefore = read(dir, "result.json").gate;
      click({ choice: "reject" });
    });
  });
  await askInSlack(dir, BOSS, connect);
  assert.equal(gateBefore, "pending");
  assert.deepEqual(seen.told, ["UOTHER"]);
  assert.equal(read(dir, "result.json").gate, "refused");
});

test("only the first click counts", async (t) => {
  const dir = await pending(t, diffOf("new"));
  const { seen, connect } = fakeSlack((click) => {
    click({ choice: "reject" });
    click({ choice: "approve" });
  });
  await askInSlack(dir, BOSS, connect);
  assert.equal(read(dir, "result.json").gate, "refused");
  assert.deepEqual(events(dir).map(({ kind }) => kind), ["review", "gate_refused"]);
  assert.equal(seen.updated.length, 1);
});

test("a click that arrives before Slack answers the post still counts", async (t) => {
  const dir = await pending(t, diffOf("new"));
  let handler: (click: Click) => void = () => assert.fail("no handler");
  const { connect } = fakeSlack(() => {}, {
    onClick: (next) => { handler = next; },
    post: async () => {
      handler({ choice: "approve", user: BOSS, ts: TS });
      return TS;
    },
  });
  await askInSlack(dir, BOSS, connect);
  assert.equal(read(dir, "result.json").gate, "applied");
});

test("a diff changed after the message is refused, and the message says so", async (t) => {
  const dir = await pending(t, diffOf("new"));
  const { seen, connect } = fakeSlack((click) => {
    writeFileSync(join(dir, "diff.patch"), diffOf("something else"));
    click({});
  });
  const outcome = await askInSlack(dir, BOSS, connect);
  assert.equal(outcome.ok, false);
  assert.match(outcome.text, /hash mismatch/);
  assert.deepEqual([read(dir, "result.json").gate, read(dir, "result.json").model_patch], ["pending", ""]);
  assert.match(JSON.stringify(seen.updated[0]), /Not applied.*hash mismatch/);
});

test("a decision stands when Slack cannot show it, and a failed post closes the connection", async (t) => {
  const dir = await pending(t, diffOf("new"));
  const down = async () => { throw new Error("slack is down"); };
  const lost = fakeSlack(() => {}, { post: down });
  await assert.rejects(askInSlack(dir, BOSS, lost.connect), /slack is down/);
  assert.equal(lost.seen.closed, 1);
  assert.equal(read(dir, "result.json").gate, "pending");

  const mute = fakeSlack((click) => click({}), { update: down });
  assert.equal((await askInSlack(dir, BOSS, mute.connect)).ok, true);
  assert.equal(read(dir, "result.json").gate, "applied");
});

test("the message says what the agent said it did, above the reasons, as its own words", async (t) => {
  const dir = await pending(t, diffOf("new"));
  /** The quoted text of the message that `folder` gives now, with the agents' names on their lines. */
  const quoted = async (...said: [string | undefined, string][]): Promise<string> => {
    for (const [agent, summary] of said) {
      appendEvent(join(dir, "audit.jsonl"), {
        runId: "run-1", arm: "controlled", taskId: TASK.instance_id, ...(agent === undefined ? {} : { agent }),
        kind: "finish", data: { summary },
      });
    }
    const { seen, connect } = fakeSlack(() => {});
    await askInSlack(dir, BOSS, connect, 20);
    const { elements } = (seen.posted[0]?.blocks as any[])[1];
    assert.match(elements[0].elements[0].text, /What the AI says it did \(nobody checked this\)/);
    assert.equal(elements[1].type, "rich_text_quote");
    assert.equal(elements[1].elements[0].type, "text");
    assert.match(elements[2].elements[0].text, /Why it waits for you/);
    return elements[1].elements[0].text;
  };
  assert.equal(await quoted(), "It gave no summary.");
  assert.equal(await quoted([undefined, "an older try"], [undefined, "The fix is a guess. <!here> \u202e"]),
    "The fix is a guess. <!here> <U+202E>");
  const team = await quoted(["writer-a", "Did a."], ["writer-b", "Did b."]);
  assert.match(team, /writer-a: Did a\.\n\nwriter-b: Did b\.$/);
  const long = await quoted(["writer-b", "x".repeat(5_000)]);
  assert.ok(long.length < MAX_SUMMARY + 60);
  assert.match(long, /\[cut: the rest is in audit\.jsonl\]$/);
});

test("the message explains the change in plain words, and quotes the agent when that fails", async (t) => {
  const dir = await pending(t, diffOf("new"));
  const plain = { problem: "A light stayed on.", change: "It now turns off.", sure: "The AI guessed. <!here>" };
  const ask = async (explain: () => Promise<typeof plain>): Promise<string> => {
    const { seen, connect } = fakeSlack(() => {});
    await askInSlack(dir, BOSS, connect, 20, explain);
    return JSON.stringify(seen.posted[0]);
  };
  const good = await ask(async () => plain);
  assert.match(good, /explained by an AI \(nobody checked this\)/);
  assert.match(good, /The problem: .*A light stayed on\..*What it changed: .*It now turns off\..*How sure it is: .*The AI guessed\./);
  assert.doesNotMatch(good, /What the AI says it did|mrkdwn/);
  const failed = await ask(async () => { throw new Error("explain: no answer in time"); });
  assert.match(failed, /What the AI says it did \(nobody checked this\).*It gave no summary\./);
  assert.match(failed, /It changed a file that checks/);
});

test("with no click in time it ends, the buttons go and the folder stays pending", async (t) => {
  const dir = await pending(t, diffOf("new"));
  const { seen, connect } = fakeSlack((click) => click({ user: "UOTHER" }));
  const outcome = await askInSlack(dir, BOSS, connect, 50);
  assert.equal(outcome.ok, false);
  assert.match(outcome.text, /Nobody decided in time/);
  assert.equal(read(dir, "result.json").gate, "pending");
  assert.deepEqual(events(dir).map(({ kind }) => kind), ["review"]);
  assert.match(JSON.stringify(seen.updated[0]), /still waits/);
  assert.doesNotMatch(JSON.stringify(seen.updated[0]), /"type":"button"/);
  assert.equal(seen.closed, 1);
});

test("a diff's text cannot act as Slack markup, hide characters or be cut in silence", async (t) => {
  const long = Array.from({ length: 200 }, (_, i) => `line ${i} ${"x".repeat(20)}`);
  const dir = await pending(t, diffOf("<!channel> <https://evil.example|safe>", "a\u202eb\u200bc", ...long));
  const { seen, connect } = fakeSlack((click) => click({ choice: "reject" }));
  await askInSlack(dir, BOSS, connect);

  const blocks = seen.posted[0]?.blocks as any[];
  const code = blocks[1].elements.find((element: any) => element.type === "rich_text_preformatted");
  // A rich text element of type `text` is shown as it is; only `mrkdwn` is parsed.
  assert.equal(code.elements[0].type, "text");
  assert.ok(code.elements[0].text.includes("<!channel> <https://evil.example|safe>"));
  assert.ok(code.elements[0].text.includes("a<U+202E>b<U+200B>c"));
  assert.ok(code.elements[0].text.length <= MAX_SHOWN);
  assert.doesNotMatch(JSON.stringify(blocks), /mrkdwn/);
  assert.match(JSON.stringify(blocks), /Shown: \d+ of 207 lines\. Read diff\.patch before you approve\./);
});

test("o slack needs a folder, the key and its file, and never prints the file", async (t) => {
  const dir = await pending(t, diffOf("new"));
  const file = join(dir, "slack.json");
  const cli = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", "slack", ...args], {
      cwd: ROOT, encoding: "utf8", timeout: 60_000, env: { ...process.env, ...env },
    });
  assert.equal(cli([]).status, 2);
  assert.match(cli(["--dir", dir], { O_APPROVAL_KEY_FILE: "" }).stderr, /no key/);
  assert.match(cli(["--dir", dir], { O_SLACK_FILE: "" }).stderr, /O_SLACK_FILE is not set/);
  for (const [text, reason] of [
    ["private-words {", /not valid JSON/],
    [JSON.stringify({ botToken: "private-words", channel: "C1", approver: "U1" }), /wrong value: botToken, appToken/],
  ] as const) {
    writeFileSync(file, text);
    const failed = cli(["--dir", dir], { O_SLACK_FILE: file });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, reason);
    assert.doesNotMatch(failed.stderr, /private-words/);
  }
  assert.equal(read(dir, "result.json").gate, "pending");
});
