# Backend tests

`npm test` runs `node --test test/*.test.js`. The tests boot the real Express app
in-process (see `_helper.js`) and talk to DynamoDB. S3 is stubbed entirely and email
goes to the console (`EMAIL_MODE=console`), so DynamoDB is the only thing they need.
The helper refuses to run against any table other than `esign-dev`.

## Running locally against DynamoDB Local (recommended)

```sh
# 1. Start DynamoDB Local (in-memory, so it's empty every time it starts)
docker run --rm -p 8000:8000 amazon/dynamodb-local -jar DynamoDBLocal.jar -inMemory -sharedDb

# 2. In another shell, from backend/
export DDB_ENDPOINT=http://localhost:8000
export AWS_REGION=us-east-1
export AWS_ACCESS_KEY_ID=local          # dummy values; DynamoDB Local ignores them
export AWS_SECRET_ACCESS_KEY=local

node scripts/create-local-table.js      # creates esign-dev (PK/SK, GSI1, GSI2); no-op if it exists
npm test
```

A plain `docker run -p 8000:8000 amazon/dynamodb-local` works too. Without `-sharedDb`,
DynamoDB Local keeps a separate database per access key and region, so keep the same
`AWS_ACCESS_KEY_ID` and `AWS_REGION` for the table script and the tests.

`create-local-table.js` refuses to run without `DDB_ENDPOINT`, so it can never create a
table in a real AWS account.

## Without DDB_ENDPOINT

If `DDB_ENDPOINT` is unset, the tests use your normal AWS credentials and hit the real
`esign-dev` table in AWS, as they always have. They clean up the items they create,
but that's still a shared dev table, so prefer DynamoDB Local.

## CI

`.github/workflows/ci.yml` runs on every push and on pull requests:

- **backend**: starts `amazon/dynamodb-local` (`-inMemory -sharedDb`) on port 8000, runs
  `npm ci`, waits for port 8000 to answer, runs `node scripts/create-local-table.js`, then
  `npm test`, with the env vars shown above. No AWS credentials are involved.
- **infra**: `npm ci` and `npm test` in `infra/`, which synthesizes the CDK stacks and checks
  them with `aws-cdk-lib/assertions`. No AWS credentials are needed.
