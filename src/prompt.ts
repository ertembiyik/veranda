import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { text } from "node:stream/consumers";
import { Refused } from "./errors.ts";

/** One line typed by the person. It goes to stderr, so stdout holds only the result. */
const line = (question: string, hidden: boolean): Promise<string> =>
  new Promise((resolve, reject) => {
    let muted = false;
    const output = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        if (!muted) process.stderr.write(chunk);
        done();
      },
    });
    const reader = createInterface({ input: process.stdin, output, terminal: true });
    reader.once("close", () => reject(new Refused("Stopped. Nothing was opened or joined.")));
    reader.question(`${question}: `, (answer) => {
      resolve(answer.trim());
      reader.close();
      if (hidden) process.stderr.write("\n");
    });
    muted = hidden;
  });

/** Asks until the answer is one `wrong` has nothing to say about. */
export const ask = async (
  question: string,
  wrong: (answer: string) => string | undefined,
  hidden = false,
): Promise<string> => {
  for (;;) {
    const answer = await line(question, hidden);
    const why = wrong(answer);
    if (why === undefined) return answer;
    process.stderr.write(`${why}\n`);
  }
};

/** A secret handed over by a script, so it is never an argument that shell history or `ps` would show. */
export const piped = async (option: string): Promise<string> => {
  const secret = process.stdin.isTTY ? "" : (await text(process.stdin)).trim();
  if (!secret) throw new Refused(`Nothing was piped in for ${option}.`, "usage_error");
  return secret;
};
