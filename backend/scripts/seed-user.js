// Create/update a user in an account. DRY RUN unless --apply.
//   node scripts/seed-user.js --table T --email a@b.com --name "A B" --account acct_x --role owner|member
//     [--account-name "Ripple"] [--plan free] [--apply]
// An owner creates ACCT#<account> if it doesn't exist (name = --account-name or --name);
// a member can only join an existing account.
// Idempotent: re-running keeps createdAt and `disabled`, so it can't re-enable a disabled user.
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { parseArgs, ddbDoc } from './_args.js';

const o = parseArgs(['table', 'email', 'name', 'account', 'role']);
if (!['owner', 'member'].includes(o.role)) { console.error('--role must be owner|member'); process.exit(2); }
for (const k of ['account-name', 'plan']) {
  if (o[k] === true) { console.error(`--${k} needs a value`); process.exit(2); }
}
const email = String(o.email).trim().toLowerCase();
const accountId = String(o.account);
const db = ddbDoc();

const acctKey = { PK: `ACCT#${accountId}`, SK: 'META' };
const account = (await db.send(new GetCommand({ TableName: o.table, Key: acctKey, ConsistentRead: true }))).Item;
let newAccount = null;
if (!account) {
  if (o.role === 'member') {
    console.error(`account ${accountId} does not exist — a member can only join an existing account (seed its owner first).`);
    process.exit(2);
  }
  newAccount = {
    ...acctKey, entity: 'account', id: accountId, name: o['account-name'] || o.name,
    plan: o.plan || 'free', createdAt: new Date().toISOString(),
  };
  console.log('CREATE ACCOUNT', JSON.stringify(newAccount));
}

const key = { PK: `USER#${email}`, SK: 'META' };
const existing = (await db.send(new GetCommand({ TableName: o.table, Key: key, ConsistentRead: true }))).Item;
const item = {
  ...key, entity: 'user', email, name: o.name, accountId, role: o.role,
  disabled: existing?.disabled ?? false, createdAt: existing?.createdAt ?? new Date().toISOString(),
};
console.log(existing ? 'UPDATE' : 'CREATE', JSON.stringify(item));
if (o.apply) {
  if (newAccount) {
    try {
      await db.send(new PutCommand({ TableName: o.table, Item: newAccount, ConditionExpression: 'attribute_not_exists(PK)' }));
    } catch (e) { if (e.name !== 'ConditionalCheckFailedException') throw e; } // created meanwhile: fine
  }
  await db.send(new PutCommand({ TableName: o.table, Item: item }));
  console.log('written.');
} else console.log('dry run — pass --apply to write.');
