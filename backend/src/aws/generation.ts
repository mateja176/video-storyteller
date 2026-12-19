import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import type { Generation, Job, ImageInput } from '../generation.ts';

export const jobKey = (owner: string, id: string) => ({
  PK: 'GEN#' + owner,
  SK: id,
});
export const documentClient = () =>
  DynamoDBDocumentClient.from(new DynamoDBClient({}));
export const lifetime = 600000;
export function awsGeneration(
  env: Record<string, string | undefined>,
  db = documentClient(),
  queue = new SQSClient({}),
): Generation | undefined {
  const TableName = env.TABLE_NAME,
    QueueUrl = env.IMAGE_GENERATION_QUEUE_URL;
  const perUser = Number(env.IMAGE_GENERATION_DAILY_USER_LIMIT),
    budget = Number(env.IMAGE_GENERATION_DAILY_BUDGET_CENTS),
    cost = Number(env.IMAGE_GENERATION_MAX_COST_CENTS);
  if (
    !TableName ||
    !QueueUrl ||
    ![perUser, budget, cost].every((n) => Number.isSafeInteger(n) && n > 0) ||
    cost > budget
  )
    return;
  async function get(owner: string, id: string): Promise<Job | undefined> {
    const { Item } = await db.send(
      new GetCommand({
        TableName,
        Key: jobKey(owner, id),
        ConsistentRead: true,
      }),
    );
    if (!Item) return;
    if (Item.status !== 'completed' && Item.deadline < Date.now())
      return { status: 'failed' };
    return { status: Item.status, assetId: Item.assetId };
  }
  async function submit(
    owner: string,
    data: ImageInput,
  ): Promise<Job | 'limit'> {
    const Key = jobKey(owner, data.requestId);
    const now = Date.now(),
      day = new Date(now).toISOString().slice(0, 10);
    const ttlEpoch = Math.floor(now / 1000) + 172800;
    const reserve = (scope: string, amount: number, limit: number) => ({
      Update: {
        TableName,
        Key: { PK: 'GENLIMIT#' + scope, SK: day },
        UpdateExpression: 'SET ttlEpoch = :ttl ADD usedUnits :amount',
        ConditionExpression:
          'attribute_not_exists(usedUnits) OR usedUnits <= :remaining',
        ExpressionAttributeValues: {
          ':ttl': ttlEpoch,
          ':amount': amount,
          ':remaining': limit - amount,
        },
      },
    });
    try {
      await db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName,
                Item: {
                  ...Key,
                  data,
                  status: 'queued',
                  deadline: now + lifetime,
                  ttlEpoch,
                },
                ConditionExpression: 'attribute_not_exists(PK)',
              },
            },
            reserve('user#' + owner, 1, perUser),
            reserve('global', cost, budget),
          ],
        }),
      );
    } catch (err) {
      const previous = await get(owner, data.requestId);
      if (previous) return previous;
      if (
        err instanceof Error &&
        err.name === 'TransactionCanceledException' &&
        'CancellationReasons' in err &&
        Array.isArray(err.CancellationReasons) &&
        err.CancellationReasons.slice(1).some(
          (reason) => reason.Code === 'ConditionalCheckFailed',
        )
      )
        return 'limit';
      throw err;
    }
    try {
      await queue.send(
        new SendMessageCommand({
          QueueUrl,
          MessageBody: JSON.stringify({ owner, jobId: data.requestId }),
        }),
      );
    } catch {
      await db.send(
        new UpdateCommand({
          TableName,
          Key,
          UpdateExpression: 'SET #s = :failed REMOVE #data',
          ConditionExpression: '#s = :queued',
          ExpressionAttributeNames: { '#s': 'status', '#data': 'data' },
          ExpressionAttributeValues: {
            ':failed': 'failed',
            ':queued': 'queued',
          },
        }),
      );
      return { status: 'failed' };
    }
    return { status: 'queued' };
  }
  return { get, submit };
}
