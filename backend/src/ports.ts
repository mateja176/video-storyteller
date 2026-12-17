import type {
  MediaItem,
  MediaKind,
  StoryWithId,
  User,
} from './contract.ts';

export interface AuthVerifier {
  verifyIdToken(idToken: string): Promise<User>;
}

export interface StoredStory {
  story: StoryWithId;
  referencedMedia: string[];
  createdAt: string;
  updatedAt: string;
}

export type PutOwnedStoryResult =
  | { status: 'created' | 'updated'; record: StoredStory }
  | { status: 'forbidden' };

export type UpdateOwnedStoryResult =
  | { status: 'updated'; record: StoredStory }
  | { status: 'not_found' };

export interface StoryStore {
  listByAuthor(authorId: string): Promise<StoredStory[]>;
  getById(storyId: string): Promise<StoredStory | null>;
  putOwned(params: {
    story: StoryWithId;
    referencedMedia: string[];
    nowIso: string;
  }): Promise<PutOwnedStoryResult>;
  updateOwned(params: {
    storyId: string;
    authorId: string;
    story: StoryWithId;
    referencedMedia: string[];
    nowIso: string;
  }): Promise<UpdateOwnedStoryResult>;
  deleteOwned(params: {
    storyId: string;
    authorId: string;
  }): Promise<boolean>;
}

export interface UploadGrant {
  assetId: string;
  kind: MediaKind;
  mediaRef: string;
  uploadUrl: string;
  method: 'PUT';
  requiredHeaders: {
    'Content-Type': string;
    'Content-Length': string;
  };
  expiresAt: string;
}

export type CompleteUploadResult =
  | { status: 'completed'; item: MediaItem }
  | { status: 'not_found' }
  | { status: 'invalid_object'; reason: string }
  | { status: 'payload_too_large'; reason: string };

export type MediaOwnershipStatus = 'ready' | 'pending' | 'foreign' | 'not_found';

export interface SignedDownloadUrl {
  url: string;
  expiresAt: string;
}

export interface MediaStore {
  createPendingUpload(params: {
    ownerId: string;
    kind: MediaKind;
    assetId: string;
    filename: string;
    contentType: string;
    size: number;
    width?: number;
    height?: number;
    uploadUrlTtlSeconds: number;
    nowIso: string;
  }): Promise<UploadGrant>;
  completeUpload(params: {
    ownerId: string;
    kind: MediaKind;
    assetId: string;
    downloadUrlTtlSeconds: number;
    nowIso: string;
  }): Promise<CompleteUploadResult>;
  listReady(params: {
    ownerId: string;
    kind: MediaKind;
    downloadUrlTtlSeconds: number;
  }): Promise<MediaItem[]>;
  deleteOwned(params: {
    ownerId: string;
    kind: MediaKind;
    assetId: string;
  }): Promise<boolean>;
  getAssetAccessStatus(params: {
    requesterId: string;
    kind: MediaKind;
    assetId: string;
  }): Promise<MediaOwnershipStatus>;
  createDownloadUrl(params: {
    ownerId: string;
    kind: MediaKind;
    assetId: string;
    ttlSeconds: number;
  }): Promise<SignedDownloadUrl>;
}

export interface IconfinderCredentials {
  clientId: string;
  clientSecret: string;
}

export interface IconfinderCredentialsProvider {
  getCredentials(): Promise<IconfinderCredentials | null>;
}

export interface SafeLogEntry {
  event: string;
  statusCode?: number;
  reason?: string;
}

export type SafeLogger = (entry: SafeLogEntry) => void;
