/** Take `count` numbers from sequence `name` in `path`, one transaction each; print them as JSON. */
import { openWithRetry } from "./open.js";

const [path, name, count] = [process.argv[2] as string, process.argv[3] as string, Number(process.argv[4])];
const store = openWithRetry(path);
const got: number[] = [];
for (let i = 0; i < count; i++) got.push(store.tx(() => store.nextSequence(name)));
store.close();
process.stdout.write(JSON.stringify(got));
