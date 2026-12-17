import { MediaItem } from 'models';
import { useRef, useState } from 'react';
import { api, uploadBinaryWithProgress } from 'services';
import { validateMediaFile } from 'utils/files';

export const useAudioUpload = (
  _uid: string,
  onUploaded?: (item: MediaItem) => void,
) => {
  const [uploadPercentage, setUploadPercentage] = useState<number | null>(null);
  const [uploadError, setUploadError] = useState('');
  const uploadInProgress = useRef(false);

  const selectAudio = async (
    accepted: File[] = [],
    rejected: File[] = [],
  ) => {
    const files = [...accepted, ...rejected];
    if (uploadInProgress.current || !files.length) return;

    const selections = files.map((file) => ({
      file,
      error: validateMediaFile(file, 'audio'),
    }));
    const errors = selections.flatMap(({ error }) => (error ? [error] : []));
    setUploadError(errors.join(' '));
    const validSelection = selections.find(({ error }) => !error);
    if (!validSelection) return;

    const { file } = validSelection;
    // Another drop can arrive before React renders the disabled control.
    // eslint-disable-next-line
    uploadInProgress.current = true;
    setUploadPercentage(0);
    try {
      const upload = await api
        .createUploadUrl({
          kind: 'audio',
          filename: file.name,
          contentType: file.type,
          size: file.size,
        })
        .catch(() => {
          throw new Error(
            `Could not upload ${file.name}. Choose the audio file again to retry.`,
          );
        });

      await uploadBinaryWithProgress({
        url: upload.uploadUrl,
        body: file,
        requiredHeaders: upload.requiredHeaders,
        onProgress: setUploadPercentage,
      }).catch(() => {
        throw new Error(
          `Could not upload ${file.name}. Choose the audio file again to retry.`,
        );
      });

      const { item } = await api
        .completeUpload({
          kind: 'audio',
          assetId: upload.assetId,
        })
        .catch(() => {
          throw new Error(
            `Could not upload ${file.name}. Choose the audio file again to retry.`,
          );
        });

      if (onUploaded) {
        onUploaded(item);
      }
    } catch (error) {
      setUploadError(
        error instanceof Error
          ? error.message
          : `Could not upload ${file.name}. Choose the audio file again to retry.`,
      );
    } finally {
      // eslint-disable-next-line
      uploadInProgress.current = false;
      setUploadPercentage(null);
    }
  };

  return { selectAudio, uploadError, uploadPercentage };
};
