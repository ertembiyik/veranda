import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { program } from "../src/cli.ts";

const FILES = [
  "README.md",
  "skills/veranda/SKILL.md",
  "docs/agents.md",
  "docs/commands.md",
  "docs/installation.md",
  "docs/tasks.md",
];
const lines = (file: string): string[] =>
  [
    ...readFileSync(join(import.meta.dir, "..", file), "utf8").matchAll(/^ *```(?:sh|bash)\n([\s\S]*?)^ *```/gm),
  ].flatMap(([, block = ""]) => block.split("\n").map((line) => line.trim()));

test.each(FILES)("every `veranda` command in %s exists, with the options it is shown with", (file) => {
  const commands = lines(file).flatMap((line) => /^(?:[A-Z_]+=\S+ )*veranda (.+?)(?:\s+#.*)?$/.exec(line)?.[1] ?? []);
  expect(commands.length).toBeGreaterThan(0);
  for (const words of commands) {
    const bare = words.replaceAll(/"[^"]*"|'[^']*'|<[^>]*>/g, "x");
    const name = bare
      .replace(/--room \S+ /, "")
      .split(/\s+/)
      .find((word) => !word.startsWith("-"));
    const command = program.commands.find((known) => known.name() === name);
    expect(command, `${file}: veranda ${words}`).toBeDefined();
    for (const option of bare.match(/--[a-z-]+/g) ?? [])
      expect(
        [...(command?.options ?? []), ...program.options].map((known) => known.long),
        `${file}: veranda ${words}`,
      ).toContain(option);
  }
});
