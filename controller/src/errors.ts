// Every refusal says whether the arm may have moved, so a caller knows if it can
// simply try again or has to look at the arm first.
export type Moved = "no" | "yes" | "unknown";
export type Code =
  | "invalid"
  | "outside_limits"
  | "busy"
  | "off"
  | "paused"
  | "conflict"
  | "expired"
  | "refused"
  | "unavailable"
  | "limited"
  | "stopped"
  | "uncertain"
  | "stop_unconfirmed"
  // Only over HTTP.
  | "wrong_mode"
  | "forbidden"
  | "not_found"
  | "not_allowed"
  | "too_large"
  | "too_many"
  | "starting";

export class ArmError extends Error {
  readonly code: Code;
  readonly moved: Moved;
  readonly details?: Record<string, unknown>;

  constructor(code: Code, message: string, moved: Moved = "no", details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.moved = moved;
    this.details = details;
  }
}

export const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
