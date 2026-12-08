/**
 * Holds an exclusive lock on a database file for a while, the way another process does while it opens, checkpoints or
 * writes the file. Prints "locked" once it holds the lock and "released" when it lets go.
 * Arguments: <db path> <milliseconds>
 */
import { DatabaseSync } from "node:sqlite";

const [path, ms] = [process.argv[2] as string, Number(process.argv[3])];
const db = new DatabaseSync(path);
db.exec("CREATE TABLE IF NOT EXISTS held (n INTEGER)");
db.exec("BEGIN EXCLUSIVE");
db.exec("INSERT INTO held (n) VALUES (1)");
process.stdout.write("locked\n");
setTimeout(() => {
  db.exec("COMMIT");
  db.close();
  process.stdout.write("released\n");
}, ms);
