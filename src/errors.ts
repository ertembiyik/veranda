import { RoomError, UNREACHABLE } from "./client.ts";

/** What `veranda` exits with. A hook always exits 1 instead: agents read a hook's 2 as "stop everything". */
export const EXIT_CODES = {
  internal_error: 1,
  usage_error: 2,
  no_room: 3,
  refused: 4,
  held_back: 5,
  rejected: 6,
  unreachable: 7,
  rate_limited: 8,
  nothing_ready: 9,
} as const;
export type ErrorCode = keyof typeof EXIT_CODES;

/** Something `veranda` will not do, said so that an agent knows what to do instead. */
export class Refused extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode = "refused",
  ) {
    super(message);
  }
}

export interface Failure {
  code: ErrorCode;
  message: string;
  /** Whether the same command may work later without anyone changing anything. */
  retryable: boolean;
}

export const failureOf = (error: unknown): Failure => {
  if (error instanceof Refused)
    return { code: error.code, message: error.message, retryable: error.code === "nothing_ready" };
  if (error instanceof RoomError) {
    const code = error.status === 429 ? "rate_limited" : error.status === UNREACHABLE ? "unreachable" : "rejected";
    return { code, message: error.message, retryable: error.passing };
  }
  return {
    code: "internal_error",
    message: `This is a bug in room. ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    retryable: false,
  };
};
