import type { KnownBlock, RichTextBlock } from "@slack/web-api";
import { posix } from "node:path";
import { approvePending, readPending, rejectPending, type Pending } from "../gate/gate.ts";
import { MAX_CHANGED_LINES, type Finding } from "../gate/review.ts";
import type { Plain } from "./explain.ts";

export type Choice = "approve" | "reject";

export interface Click {
  choice: Choice;
  /** The Slack id of who clicked, as Slack reports it. */
  user: string;
  /** The message whose button was clicked. */
  ts: string;
}

export interface Message {
  text: string;
  blocks: KnownBlock[];
}

/** What O needs of Slack. */
export interface Slack {
  onClick(handler: (click: Click) => void): void;
  /** Posts to the configured channel and gives the message's id. */
  post(message: Message): Promise<string>;
  update(ts: string, message: Message): Promise<void>;
  /** Shows a line only to `user`. */
  tell(user: string, text: string): Promise<void>;
  close(): Promise<void>;
}

export interface Outcome {
  /** False when the gate refused to act, or nobody clicked in time. */
  ok: boolean;
  text: string;
}

/** The most characters of a diff that a message shows, cut at a line. */
export const MAX_SHOWN = 2_900;
/**
 * The longest wait for a click. At its end the command stops, the message loses its buttons
 * and the folder stays pending. It also bounds the reconnections of the socket.
 */
export const MAX_CLICK_WAIT_MS = 24 * 60 * 60 * 1000;
/** The most characters that a message shows of what the agents said, in all. */
export const MAX_SUMMARY = 1_500;
/** The most findings that a message lists. */
const MAX_FINDINGS = 10;

/** Writes control and invisible characters as `<U+XXXX>`, so that the approver sees them. */
export function visible(text: string): string {
  return text.replace(/[^\P{C}\n\t]/gu, (char) =>
    `<U+${(char.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")}>`);
}

/** The first whole lines that fit, and how many lines there are in all. */
function shown(diff: Buffer): { text: string; lines: number; total: number } {
  const all = visible(diff.toString("utf8").replace(/\n$/, "")).split("\n");
  let size = 0;
  let lines = 0;
  while (lines < all.length && size + (all[lines] as string).length + 1 <= MAX_SHOWN) {
    size += (all[lines] as string).length + 1;
    lines++;
  }
  return { text: all.slice(0, lines).join("\n"), lines, total: all.length };
}

/** What the agents said they did, each with its name in a team. */
function said(summaries: Pending["summaries"]): string {
  const text = summaries
    .map(({ agent, summary }) => visible(`${agent === undefined || summaries.length === 1 ? "" : `${agent}: `}${summary.trim()}`))
    .join("\n\n");
  if (text === "") return "It gave no summary.";
  return text.length <= MAX_SUMMARY ? text : `${text.slice(0, MAX_SUMMARY)} [cut: the rest is in audit.jsonl]`;
}

/** Why the gate holds the change, for someone who does not program. The code below has the full paths. */
function why({ rule, file, reason }: Finding): string {
  const name = posix.basename(file);
  const because = reason === undefined ? "" : `: ${reason}`;
  const words: Record<Finding["rule"], string> = {
    "test-file": `It changed a file that checks that the program works (${name})`,
    "too-large": `It is a big change, of more than ${MAX_CHANGED_LINES} lines`,
    binary: `It has a file that cannot be read as text (${name})`,
    "outside-root": `It touches something outside the project (${file})`,
    empty: "It changed nothing",
    reviewer: `The AI that reviews the work has a doubt${because}`,
    escalation: `The AI asked for a person${because}`,
  };
  // A rule that this list does not know is shown as it is, never left out.
  return visible(words[rule] ?? `${rule}: ${file}${because}`).slice(0, 300);
}

const bold = (text: string) => ({ type: "text" as const, text, style: { bold: true } });

/** What the AI did: in plain words when there are some, else in the agent's own. */
function story(summaries: Pending["summaries"], plain: Plain | undefined): RichTextBlock["elements"] {
  if (plain === undefined) {
    return [
      { type: "rich_text_section", elements: [bold("What the AI says it did (nobody checked this)")] },
      { type: "rich_text_quote", elements: [{ type: "text", text: said(summaries) }] },
    ];
  }
  const parts = [["The problem", plain.problem], ["What it changed", plain.change], ["How sure it is", plain.sure]] as const;
  return [
    { type: "rich_text_section", elements: [bold("What the AI did, explained by an AI (nobody checked this)")] },
    {
      type: "rich_text_list", style: "bullet",
      elements: parts.map(([name, text]) => ({
        type: "rich_text_section", elements: [bold(`${name}: `), { type: "text", text: visible(text) }],
      })),
    },
  ];
}

/**
 * The words are the agent's or come from its diff, so they go in rich text elements, which
 * Slack shows as they are: a link or a mention written in a diff stays text.
 */
function request({ hash, diff, findings, taskId, summaries }: Pending, plain: Plain | undefined): Message {
  const { text, lines, total } = shown(diff);
  const reasons = findings.slice(0, MAX_FINDINGS).map(why);
  if (findings.length > MAX_FINDINGS) reasons.push(`and ${findings.length - MAX_FINDINGS} more, in review.json`);
  const cut = lines < total ? `\nShown: ${lines} of ${total} lines. Read diff.patch before you approve.` : "";
  const body: RichTextBlock = {
    type: "rich_text",
    elements: [
      ...story(summaries, plain),
      { type: "rich_text_section", elements: [bold("Why it waits for you")] },
      {
        type: "rich_text_list", style: "bullet",
        elements: reasons.map((reason) => ({ type: "rich_text_section", elements: [{ type: "text", text: reason }] })),
      },
      { type: "rich_text_section", elements: [bold("The code, for whoever wants to check it")] },
      ...(text === "" ? [] : [{ type: "rich_text_preformatted" as const, elements: [{ type: "text" as const, text }] }]),
      { type: "rich_text_section", elements: [{ type: "text", text: `${taskId}, change ${hash.slice(0, 12)}${cut}` }] },
    ],
  };
  const title = "The AI finished a fix. It needs your approval.";
  return {
    text: title,
    blocks: [
      { type: "section", text: { type: "plain_text", text: title } },
      body,
      {
        type: "actions",
        elements: [
          { type: "button", action_id: "approve", style: "primary", text: { type: "plain_text", text: "Approve" } },
          { type: "button", action_id: "reject", style: "danger", text: { type: "plain_text", text: "Reject" } },
        ],
      },
    ],
  };
}

function decide(dir: string, { hash, taskId }: Pending, { choice, user }: Click): Outcome {
  const by = `slack:${user}`;
  const change = `the change ${hash.slice(0, 12)} of ${taskId}`;
  try {
    if (choice === "approve") {
      approvePending(dir, hash, by);
      return { ok: true, text: `Approved and applied: ${change}.` };
    }
    rejectPending(dir, hash, by);
    return { ok: true, text: `Rejected: ${change}. Nothing was applied.` };
  } catch (error) {
    return { ok: false, text: `Not applied: ${change}. ${visible((error as Error).message)}` };
  }
}

/**
 * Shows a pending diff in Slack and waits until `approver` clicks. The decision goes through
 * the gate with the hash of the bytes that were shown, so a diff changed after the message
 * is refused. A click of anyone else decides nothing. The first valid click is the only one.
 * `explain` puts the change in plain words; when it fails, the message quotes the agent instead.
 * After `maxWaitMs` with no valid click, nothing is decided and the folder stays pending.
 */
export async function askInSlack(
  dir: string,
  approver: string,
  connect: () => Promise<Slack>,
  maxWaitMs = MAX_CLICK_WAIT_MS,
  explain?: (pending: Pending) => Promise<Plain>,
): Promise<Outcome> {
  const pending = readPending(dir);
  const plain = await explain?.(pending).catch((error: unknown) => {
    warn(error);
    return undefined;
  });
  const slack = await connect();
  let timer: NodeJS.Timeout | undefined;
  try {
    let ts: string | undefined;
    let settle: (click: Click | undefined) => void;
    const clicked = new Promise<Click | undefined>((resolve) => { settle = resolve; });
    const early: Click[] = [];
    const take = (click: Click): void => {
      // A click can arrive before Slack has answered with the message's id.
      if (ts === undefined) early.push(click);
      if (click.ts !== ts) return;
      if (click.user !== approver) {
        slack.tell(click.user, "Only the approver can decide on this change.").catch(warn);
        return;
      }
      settle(click);
    };
    slack.onClick(take);
    const message = request(pending, plain);
    ts = await slack.post(message);
    early.forEach(take);
    timer = setTimeout(() => settle(undefined), maxWaitMs);
    const click = await clicked;
    const outcome = click === undefined
      ? { ok: false, text: `Nobody decided in time on ${pending.taskId}. Nothing was applied, and the change still waits.` }
      : decide(dir, pending, click);
    // The decision stands even if Slack cannot show it.
    const [title, body] = message.blocks as [KnownBlock, KnownBlock];
    await slack.update(ts, {
      text: outcome.text,
      blocks: [title, body, { type: "section", text: { type: "plain_text", text: outcome.text.slice(0, 3_000) } }],
    }).catch(warn);
    return outcome;
  } finally {
    clearTimeout(timer);
    await slack.close();
  }
}

function warn(error: unknown): void {
  process.stderr.write(`o: slack: ${(error as Error).message}\n`);
}
