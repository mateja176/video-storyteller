import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DeleteCommandOutput,
  type GetCommandOutput,
  type PutCommandOutput,
  type QueryCommandOutput,
  type UpdateCommandOutput,
} from '@aws-sdk/lib-dynamodb';
import type { CanvasAction, StoryWithId } from '../contract.ts';
import type {
  PutOwnedStoryResult,
  StoredStory,
  StoryStore,
  UpdateOwnedStoryResult,
} from '../ports.ts';

export const STORY_SK = 'META';
export const STORY_GSI1_NAME = 'GSI1';

export function storyPk(storyId: string): string {
  return `STORY#${storyId}`;
}

export function userStoriesGsi1Pk(authorId: string): string {
  return `USER#${authorId}#STORIES`;
}

export function storyGsi1Sk(updatedAtIso: string, storyId: string): string {
  return `${updatedAtIso}#${storyId}`;
}

export type DynamoStoryCommand =
  | GetCommand
  | PutCommand
  | UpdateCommand
  | DeleteCommand
  | QueryCommand;

export interface DynamoDocumentClientLike {
  send(command: DynamoStoryCommand): Promise<unknown>;
}

export interface DynamoStoryStoreOptions {
  tableName: string;
  docClient: DynamoDocumentClientLike;
}

interface DynamoStoryItem {
  PK: string;
  SK: string;
  GSI1PK: string;
  GSI1SK: string;
  entityType: 'STORY';
  id: string;
  name: string;
  authorId: string;
  isPublic: boolean;
  audioId: string;
  audioSrc: string;
  durations: number[];
  actions: CanvasAction[];
  referencedMedia: string[];
  createdAt: string;
  updatedAt: string;
}

function isConditionalCheckFailed(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const record = err as { name?: unknown; __type?: unknown };
  if (record.name === 'ConditionalCheckFailedException') {
    return true;
  }
  return (
    typeof record.__type === 'string' &&
    record.__type.endsWith('ConditionalCheckFailedException')
  );
}

function itemToStoredStory(item: Record<string, unknown>): StoredStory {
  const story: StoryWithId = {
    id: String(item.id ?? ''),
    name: String(item.name ?? ''),
    authorId: String(item.authorId ?? ''),
    isPublic: Boolean(item.isPublic),
    audioId: typeof item.audioId === 'string' ? item.audioId : '',
    audioSrc: typeof item.audioSrc === 'string' ? item.audioSrc : '',
    durations: Array.isArray(item.durations)
      ? structuredClone(item.durations as number[])
      : [],
    actions: Array.isArray(item.actions)
      ? structuredClone(item.actions as CanvasAction[])
      : [],
  };
  const referencedMedia = Array.isArray(item.referencedMedia)
    ? (item.referencedMedia.filter(
        (entry): entry is string => typeof entry === 'string',
      ))
    : [];
  const updatedAt = typeof item.updatedAt === 'string' ? item.updatedAt : '';
  const createdAt =
    typeof item.createdAt === 'string' ? item.createdAt : updatedAt;

  return {
    story,
    referencedMedia,
    createdAt,
    updatedAt,
  };
}

export class DynamoStoryStore implements StoryStore {
  private readonly tableName: string;
  private readonly docClient: DynamoDocumentClientLike;

  constructor(options: DynamoStoryStoreOptions) {
    if (!options.tableName.trim()) {
      throw new Error('DynamoStoryStore requires a non-empty tableName.');
    }
    this.tableName = options.tableName;
    this.docClient = options.docClient;
  }

  async listByAuthor(authorId: string): Promise<StoredStory[]> {
    const records: StoredStory[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const output = (await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: STORY_GSI1_NAME,
          KeyConditionExpression: 'GSI1PK = :gsi1pk',
          ExpressionAttributeValues: {
            ':gsi1pk': userStoriesGsi1Pk(authorId),
          },
          ScanIndexForward: false,
          ExclusiveStartKey: exclusiveStartKey,
        }),
      )) as QueryCommandOutput;

      if (Array.isArray(output.Items)) {
        for (const item of output.Items) {
          records.push(itemToStoredStory(item as Record<string, unknown>));
        }
      }
      exclusiveStartKey = output.LastEvaluatedKey as
        | Record<string, unknown>
        | undefined;
    } while (exclusiveStartKey !== undefined);

    return records;
  }

  async getById(storyId: string): Promise<StoredStory | null> {
    const output = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          PK: storyPk(storyId),
          SK: STORY_SK,
        },
      }),
    )) as GetCommandOutput;

    if (!output.Item) {
      return null;
    }
    return itemToStoredStory(output.Item as Record<string, unknown>);
  }

  async putOwned(params: {
    story: StoryWithId;
    referencedMedia: string[];
    nowIso: string;
  }): Promise<PutOwnedStoryResult> {
    const uniqueMedia = [...new Set(params.referencedMedia)];
    const storyClone = structuredClone(params.story);
    const item: DynamoStoryItem = {
      PK: storyPk(storyClone.id),
      SK: STORY_SK,
      GSI1PK: userStoriesGsi1Pk(storyClone.authorId),
      GSI1SK: storyGsi1Sk(params.nowIso, storyClone.id),
      entityType: 'STORY',
      id: storyClone.id,
      name: storyClone.name,
      authorId: storyClone.authorId,
      isPublic: storyClone.isPublic,
      audioId: storyClone.audioId,
      audioSrc: storyClone.audioSrc,
      durations: storyClone.durations,
      actions: storyClone.actions,
      referencedMedia: uniqueMedia,
      createdAt: params.nowIso,
      updatedAt: params.nowIso,
    };

    try {
      const output = (await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(PK) OR authorId = :uid',
          ExpressionAttributeValues: {
            ':uid': storyClone.authorId,
          },
          ReturnValues: 'ALL_OLD',
        }),
      )) as PutCommandOutput;

      const oldItem = output.Attributes as Record<string, unknown> | undefined;
      const existed = oldItem !== undefined;
      const createdAt =
        oldItem && typeof oldItem.createdAt === 'string'
          ? oldItem.createdAt
          : params.nowIso;

      return {
        status: existed ? 'updated' : 'created',
        record: {
          story: storyClone,
          referencedMedia: uniqueMedia,
          createdAt,
          updatedAt: params.nowIso,
        },
      };
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        return { status: 'forbidden' };
      }
      throw err;
    }
  }

  async updateOwned(params: {
    storyId: string;
    authorId: string;
    story: StoryWithId;
    referencedMedia: string[];
    nowIso: string;
  }): Promise<UpdateOwnedStoryResult> {
    const uniqueMedia = [...new Set(params.referencedMedia)];
    const sanitizedStory: StoryWithId = {
      ...structuredClone(params.story),
      id: params.storyId,
      authorId: params.authorId,
    };

    try {
      const output = (await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: {
            PK: storyPk(params.storyId),
            SK: STORY_SK,
          },
          ConditionExpression: 'attribute_exists(PK) AND authorId = :uid',
          UpdateExpression:
            'SET #name = :name, isPublic = :isPublic, audioId = :audioId, audioSrc = :audioSrc, durations = :durations, actions = :actions, referencedMedia = :referencedMedia, updatedAt = :updatedAt, GSI1SK = :gsi1sk',
          ExpressionAttributeNames: {
            '#name': 'name',
          },
          ExpressionAttributeValues: {
            ':uid': params.authorId,
            ':name': sanitizedStory.name,
            ':isPublic': sanitizedStory.isPublic,
            ':audioId': sanitizedStory.audioId,
            ':audioSrc': sanitizedStory.audioSrc,
            ':durations': sanitizedStory.durations,
            ':actions': sanitizedStory.actions,
            ':referencedMedia': uniqueMedia,
            ':updatedAt': params.nowIso,
            ':gsi1sk': storyGsi1Sk(params.nowIso, params.storyId),
          },
          ReturnValues: 'ALL_NEW',
        }),
      )) as UpdateCommandOutput;

      if (output.Attributes) {
        return {
          status: 'updated',
          record: itemToStoredStory(output.Attributes as Record<string, unknown>),
        };
      }

      return {
        status: 'updated',
        record: {
          story: sanitizedStory,
          referencedMedia: uniqueMedia,
          createdAt: params.nowIso,
          updatedAt: params.nowIso,
        },
      };
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        return { status: 'not_found' };
      }
      throw err;
    }
  }

  async deleteOwned(params: {
    storyId: string;
    authorId: string;
  }): Promise<boolean> {
    try {
      (await this.docClient.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: {
            PK: storyPk(params.storyId),
            SK: STORY_SK,
          },
          ConditionExpression: 'attribute_exists(PK) AND authorId = :uid',
          ExpressionAttributeValues: {
            ':uid': params.authorId,
          },
        }),
      )) as DeleteCommandOutput;
      return true;
    } catch (err) {
      if (isConditionalCheckFailed(err)) {
        return false;
      }
      throw err;
    }
  }
}
