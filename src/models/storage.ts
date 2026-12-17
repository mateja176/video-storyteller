export type MediaKind = 'image' | 'audio';

export interface MediaItem {
  id: string;
  kind: MediaKind;
  name: string;
  contentType: string;
  size: number;
  width?: number;
  height?: number;
  mediaRef: string;
  downloadUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface CustomMetadata {
  name: string;
  id: string;
  width: number;
  height: number;
}

export type DownloadUrl = string;

export interface WithDownloadUrl {
  downloadUrl: DownloadUrl;
}

export interface StorageFile extends WithDownloadUrl {
  id: string;
  kind: MediaKind;
  name: string;
  size: number;
  timeCreated: string;
  updated: string;
  contentType: string;
  mediaRef: string;
  customMetadata: CustomMetadata;
}

export type StorageFiles = Array<StorageFile>;

export const mediaItemToStorageFile = (item: MediaItem): StorageFile => ({
  id: item.id,
  kind: item.kind,
  name: item.id,
  size: item.size,
  timeCreated: item.createdAt,
  updated: item.updatedAt,
  contentType: item.contentType,
  mediaRef: item.mediaRef,
  downloadUrl: item.downloadUrl,
  customMetadata: {
    name: item.name,
    id: item.id,
    width: typeof item.width === 'number' ? item.width : 0,
    height: typeof item.height === 'number' ? item.height : 0,
  },
});
