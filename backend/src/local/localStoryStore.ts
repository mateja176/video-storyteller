import type { StoryWithId } from '../contract.ts';
import type {
  PutOwnedStoryResult,
  StoredStory,
  StoryStore,
  UpdateOwnedStoryResult,
} from '../ports.ts';

function cloneRecord(record: StoredStory): StoredStory {
  return structuredClone(record);
}

export class LocalStoryStore implements StoryStore {
  private readonly records = new Map<string, StoredStory>();

  async listByAuthor(authorId: string): Promise<StoredStory[]> {
    const owned: StoredStory[] = [];
    for (const record of this.records.values()) {
      if (record.story.authorId === authorId) {
        owned.push(cloneRecord(record));
      }
    }
    owned.sort((a, b) => {
      const aKey = `${a.updatedAt}#${a.story.id}`;
      const bKey = `${b.updatedAt}#${b.story.id}`;
      if (aKey === bKey) {
        return 0;
      }
      return aKey < bKey ? 1 : -1;
    });
    return owned;
  }

  async getById(storyId: string): Promise<StoredStory | null> {
    const found = this.records.get(storyId);
    return found ? cloneRecord(found) : null;
  }

  async putOwned(params: {
    story: StoryWithId;
    referencedMedia: string[];
    nowIso: string;
  }): Promise<PutOwnedStoryResult> {
    const existing = this.records.get(params.story.id);
    if (existing && existing.story.authorId !== params.story.authorId) {
      return { status: 'forbidden' };
    }

    const record: StoredStory = {
      story: structuredClone(params.story),
      referencedMedia: [...new Set(params.referencedMedia)],
      createdAt: existing ? existing.createdAt : params.nowIso,
      updatedAt: params.nowIso,
    };
    this.records.set(params.story.id, record);
    return {
      status: existing ? 'updated' : 'created',
      record: cloneRecord(record),
    };
  }

  async updateOwned(params: {
    storyId: string;
    authorId: string;
    story: StoryWithId;
    referencedMedia: string[];
    nowIso: string;
  }): Promise<UpdateOwnedStoryResult> {
    const existing = this.records.get(params.storyId);
    if (!existing || existing.story.authorId !== params.authorId) {
      return { status: 'not_found' };
    }

    const record: StoredStory = {
      story: {
        ...structuredClone(params.story),
        id: params.storyId,
        authorId: params.authorId,
      },
      referencedMedia: [...new Set(params.referencedMedia)],
      createdAt: existing.createdAt,
      updatedAt: params.nowIso,
    };
    this.records.set(params.storyId, record);
    return { status: 'updated', record: cloneRecord(record) };
  }

  async deleteOwned(params: {
    storyId: string;
    authorId: string;
  }): Promise<boolean> {
    const existing = this.records.get(params.storyId);
    if (!existing || existing.story.authorId !== params.authorId) {
      return false;
    }
    this.records.delete(params.storyId);
    return true;
  }

  clear(): void {
    this.records.clear();
  }
}
