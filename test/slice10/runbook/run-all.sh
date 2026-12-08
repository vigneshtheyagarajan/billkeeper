#!/bin/bash
# Runs every procedure of docs/runbook.md on real database files (in a scratch folder, /tmp/rb by default) and writes
# one transcript per incident next to this script. Needs `npm run build` first (it runs dist/cli/index.js) and takes
# about two minutes (the backlog procedure waits for a real one-minute retry). Usage: test/slice10/runbook/run-all.sh
set -u
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
OUT="$ROOT/test/slice10/runbook"
export NODE_NO_WARNINGS=1 BILLKEEPER_LOG=off
BK="node $ROOT/dist/cli/index.js"
SETUP="node --import tsx $ROOT/test/slice10/runbook-setup.ts"
KEY=runbook-api-key-0123456789abcdef
rm -rf /tmp/rb && mkdir -p /tmp/rb && cd /tmp/rb
show() { echo "\$ $*"; bash -c "$*"; echo "(exit $?)"; }
api() { curl -s -X "$1" "localhost:$PORT$2" -H "authorization: Bearer $KEY" ${3:+-H "content-type: application/json" -d "$3"}; echo; }
export -f api
alias billkeeper="$BK"
billkeeper() { $BK "$@"; }
export -f billkeeper
export BK KEY

# ---------------------------------------------------------------- 1. stuck
(cd "$ROOT" && $SETUP stuck /tmp/rb/stuck.db) >/dev/null
export BILLKEEPER_DB=stuck.db
{
show billkeeper verify
show billkeeper run
SUB=$(node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("stuck.db",{readOnly:true});console.log(d.prepare("select s.id from subscriptions s left join plans p on p.id=s.plan_id where p.id is null").get().id)')
PLAN=$(node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("stuck.db",{readOnly:true});console.log(d.prepare("select s.plan_id from subscriptions s left join plans p on p.id=s.plan_id where p.id is null").get().plan_id)')
show billkeeper backup stuck-before-repair.db
show "node -e 'const { DatabaseSync } = require(\"node:sqlite\"); const db = new DatabaseSync(\"stuck-nightly.db\", { readOnly: true }); console.log(db.prepare(\"SELECT id, data FROM plans WHERE id = ?\").get(\"$PLAN\"))'"
show "node -e 'const { DatabaseSync } = require(\"node:sqlite\"); const db = new DatabaseSync(\"stuck.db\"); db.exec(\"ATTACH DATABASE \\\"stuck-nightly.db\\\" AS nightly\"); console.log(db.prepare(\"INSERT INTO plans SELECT * FROM nightly.plans WHERE id = ?\").run(\"$PLAN\"))'"
show billkeeper run
show billkeeper verify
} > stuck.txt 2>&1

# ---------------------------------------------------------------- 2. failing
(cd "$ROOT" && $SETUP failing /tmp/rb/failing.db) >/dev/null
export BILLKEEPER_DB=failing.db PORT=18091 BILLKEEPER_API_KEY=$KEY BILLKEEPER_PORT=18091 BILLKEEPER_TICK_MS=3600000
$BK serve >/dev/null 2>&1 &
SERVE=$!
sleep 1.5
{
show billkeeper invoices --status open
INV=$(node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("failing.db",{readOnly:true});console.log(d.prepare("select id from invoices where status=?").get("open").id)')
SUB=$(node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("failing.db",{readOnly:true});console.log(d.prepare("select subscription_id from invoices where status=?").get("open").subscription_id)')
export INV SUB PORT
show "billkeeper events --after 0 | grep -E 'payment.failed|past_due|payment_failed'"
show "api GET /v1/invoices/$INV | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>{const i=JSON.parse(s);console.log({status:i.status,number:i.number,amountDue:i.amountDue,attemptCount:i.attemptCount,nextAttemptAt:new Date(i.nextAttemptAt).toISOString(),lastError:i.lastError})})'"
show "api POST /v1/invoices/$INV/pay"
show "api GET /v1/subscriptions/$SUB | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>console.log(JSON.parse(s).status))'"
show billkeeper verify
} > failing.txt 2>&1
kill $SERVE; wait $SERVE 2>/dev/null

# ---------------------------------------------------------------- 3. locked
cp failing.db locked.db
SUB=$(node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("locked.db",{readOnly:true});console.log(d.prepare("select id from subscriptions").get().id)')
export BILLKEEPER_DB=locked.db PORT=18092 BILLKEEPER_PORT=18092
$BK serve >/dev/null 2>&1 &
SERVE=$!
sleep 1.5
# Another process (here a script standing in for a long maintenance job) holds the write lock for 20 seconds.
node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("locked.db");d.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");console.log("holding");setTimeout(()=>{d.exec("ROLLBACK");process.exit(0)},20000)' > holder.out &
HOLDER=$!
sleep 0.7
{
show "api POST /v1/customers '{\"email\": \"new@example.com\", \"name\": \"New\"}'"
show "curl -s -o /dev/null -D - -X POST localhost:18092/v1/customers -H \"authorization: Bearer \$KEY\" -H 'content-type: application/json' -d '{\"email\": \"new@example.com\", \"name\": \"New\"}' | grep -iE '^(HTTP|retry-after)'"
show "BILLKEEPER_BUSY_TIMEOUT_MS=500 billkeeper schedule $SUB --at +1d --quantity 5"
show "for p in /proc/[0-9]*; do ls -l \$p/fd 2>/dev/null | grep -q 'locked.db\$' && ps -o pid=,args= -p \${p#/proc/}; done; true"
show "kill $HOLDER"
sleep 0.5
show "api POST /v1/customers '{\"email\": \"new@example.com\", \"name\": \"New\"}'"
show billkeeper verify
} > locked.txt 2>&1
kill $SERVE; wait $SERVE 2>/dev/null

# ---------------------------------------------------------------- 4. backlog
STATUS_FILE=/tmp/rb/endpoint-status
echo 500 > $STATUS_FILE
node -e 'const fs=require("fs");require("http").createServer((q,r)=>{q.resume();q.on("end",()=>{r.writeHead(Number(fs.readFileSync(process.argv[1],"utf8")));r.end()})}).listen(18099)' $STATUS_FILE &
RECEIVER=$!
(cd "$ROOT" && $SETUP backlog /tmp/rb/backlog.db http://127.0.0.1:18099/hooks) >/dev/null
export BILLKEEPER_DB=backlog.db PORT=18093 BILLKEEPER_PORT=18093 BILLKEEPER_ALLOW_PRIVATE_WEBHOOKS=1
$BK serve >/dev/null 2>&1 &
SERVE=$!
sleep 1.5
{
show billkeeper run
show "api GET /metrics | grep -E '^billkeeper_(webhook|events)'"
show "api GET '/v1/webhooks/whk_runbookbacklog01/deliveries' | node -e 'let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>{const r=JSON.parse(s).items;const by={};for(const d of r){const k=d.status+\" / \"+(d.lastError??\"-\");by[k]=(by[k]??0)+1}console.log(by,\"next attempt:\",new Date(Math.min(...r.map(d=>d.nextAttemptAt??Infinity))).toISOString())})'"
show "echo 200 > endpoint-status"
show "sleep 61"
show billkeeper run
show "api GET /metrics | grep -E '^billkeeper_webhook'"
} > backlog.txt 2>&1
kill $SERVE $RECEIVER; wait 2>/dev/null

# ---------------------------------------------------------------- 5. damaged
cp $ROOT/test/slice9/fixtures/original-0.1.0.db damaged.db
export BILLKEEPER_DB=damaged.db
{
show billkeeper verify
show billkeeper backup damaged-before-repair.db
show billkeeper replay-credits
DUP=$(node -e 'const {DatabaseSync}=require("node:sqlite");const d=new DatabaseSync("damaged.db",{readOnly:true});const rows=d.prepare("select id, data from payments order by rowid").all().map(r=>JSON.parse(r.data)).filter(p=>p.status==="succeeded");const seen=new Set();for(const p of rows){const k=p.invoiceId+"#"+p.attempt;if(seen.has(k)){console.log(p.id);break}seen.add(k)}')
show "billkeeper replay-credits --reverse $DUP --note 'duplicate from the 0.1.0 replay bug, INC-0042'"
show billkeeper replay-credits
show billkeeper verify
} > damaged.txt 2>&1
cp stuck.txt failing.txt locked.txt backlog.txt damaged.txt "$OUT/"
echo "transcripts written to $OUT"
