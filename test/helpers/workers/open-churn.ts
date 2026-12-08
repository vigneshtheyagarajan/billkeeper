/** Open the database, write once and close it again, `count` times; print how many opens failed and why. */
import { Db } from "../../../src/storage/db.js";

const [path, count] = [process.argv[2] as string, Number(process.argv[3])];
let failures = 0;
const messages = new Set<string>();
for (let i = 0; i < count; i++) {
  let db: Db | undefined;
  try {
    db = new Db(path);
    const d = db;
    d.tx(() => d.run("INSERT INTO settings (key, value) VALUES ('churn', '1') ON CONFLICT (key) DO UPDATE SET value = value + 1"));
  } catch (e) {
    failures += 1;
    messages.add(e instanceof Error ? e.message : String(e));
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}
process.stdout.write(JSON.stringify({ failures, messages: [...messages] }));
