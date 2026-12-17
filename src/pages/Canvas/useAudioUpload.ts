import 'firebase/storage';
import { useRef, useState } from 'react';
import { putString } from 'rxfire/storage';
import { tap } from 'rxjs/operators';
import { firebase } from 'services';
import urlJoin from 'url-join';
import { readFileAsDataUrl, validateMediaFile } from 'utils/files';
import { v4 } from 'uuid';

export const useAudioUpload = (uid: string) => {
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
      const dataUrl = await readFileAsDataUrl(file).catch(() => {
        throw new Error(
          `Could not read ${file.name}. Choose the audio file again to retry.`,
        );
      });
      const id = v4();
      const ref = firebase.storage().ref(urlJoin('audio', uid, id));
      await putString(ref, dataUrl, 'data_url', {
        customMetadata: { name: file.name, id },
      })
        .pipe(
          tap(({ bytesTransferred, totalBytes }) => {
            setUploadPercentage(
              totalBytes > 0
                ? Math.round((bytesTransferred / totalBytes) * 100)
                : 0,
            );
          }),
        )
        .toPromise()
        .catch(() => {
          throw new Error(
            `Could not upload ${file.name}. Choose the audio file again to retry.`,
          );
        });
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
