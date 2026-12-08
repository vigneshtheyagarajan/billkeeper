/**
 * Text from the database (a cancellation reason, a customer's name, a plan name) is shown on an operator's terminal.
 * Control characters in it could move the cursor, rewrite earlier lines or change the terminal's settings (ANSI escape
 * sequences), and bidirectional overrides could make text read differently from what it is. Everything the command
 * line prints goes through this: such characters are written as \uXXXX, which is also valid inside JSON strings (and
 * they can only occur inside strings), so --json output stays valid JSON. Tabs and newlines are kept.
 */
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function terminalSafe(s: string): string {
  return s.replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
