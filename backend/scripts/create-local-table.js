// Create the test table in DynamoDB Local (CI and local test runs only).
//   DDB_ENDPOINT=http://localhost:8000 node scripts/create-local-table.js [--table esign-dev]
// Mirrors the production key schema: PK/SK plus GSI1 (owner) and GSI2 (account).
// Refuses to run without DDB_ENDPOINT so it can never create a table in a real AWS account.
import { DynamoDBClient, CreateTableCommand, DescribeTableCommand } from '@aws-sdk/client-dynamodb';

if (!process.env.DDB_ENDPOINT) {
  console.error('DDB_ENDPOINT is required (this script only targets DynamoDB Local).');
  process.exit(2);
}
const i = process.argv.indexOf('--table');
const TableName = i > -1 ? process.argv[i + 1] : 'esign-dev';
const client = new DynamoDBClient({
  region: process.env.AWS_REGION || 'us-east-1', endpoint: process.env.DDB_ENDPOINT,
  credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID || 'local', secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || 'local' },
});

const S = 'S';
const gsi = (n) => ({
  IndexName: `GSI${n}`,
  KeySchema: [{ AttributeName: `GSI${n}PK`, KeyType: 'HASH' }, { AttributeName: `GSI${n}SK`, KeyType: 'RANGE' }],
  Projection: { ProjectionType: 'ALL' },
});

try {
  await client.send(new DescribeTableCommand({ TableName }));
  console.log(`${TableName} already exists`);
} catch (e) {
  if (e.name !== 'ResourceNotFoundException') throw e;
  await client.send(new CreateTableCommand({
    TableName, BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: ['PK', 'SK', 'GSI1PK', 'GSI1SK', 'GSI2PK', 'GSI2SK'].map(a => ({ AttributeName: a, AttributeType: S })),
    KeySchema: [{ AttributeName: 'PK', KeyType: 'HASH' }, { AttributeName: 'SK', KeyType: 'RANGE' }],
    GlobalSecondaryIndexes: [gsi(1), gsi(2)],
  }));
  console.log(`created ${TableName}`);
}
