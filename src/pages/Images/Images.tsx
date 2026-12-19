import {
  Box,
  Button,
  Checkbox,
  FormControlLabel,
  TextField,
  Typography,
} from '@material-ui/core';
import { Link } from 'components';
import { mediaItemToStorageFile, StorageFile } from 'models';
import React, { useEffect, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { api, ApiError, GenerationInput } from 'services';
import {
  createFetchFiles,
  createFile,
  createMergeMediaUrls,
  selectStorageFilesLoading,
  selectStorageImages,
  selectUid,
} from 'store';
import { storageImageWidth, storageImageWidthMinusScroll } from 'styles';
import urlJoin from 'url-join';
import { absoluteRootPaths, secondaryPaths } from 'utils';
import { v4 } from 'uuid';
import ImageBlock from './ImageBlock';

export interface ImagesProps
  extends Pick<
    React.HTMLProps<HTMLDivElement>,
    'onMouseEnter' | 'onMouseLeave'
  > {
  heightExpression?: string;
}

const Images: React.FC<ImagesProps> = ({ heightExpression, ...events }) => {
  const dispatch = useDispatch();
  const files = useSelector(selectStorageImages);
  const loading = useSelector(selectStorageFilesLoading);
  const uid = useSelector(selectUid);
  const key = 'image-job:' + uid;
  const [enabled, setEnabled] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [style, setStyle] = useState('storybook');
  const [transparent, setTransparent] = useState(true);
  const [reference, setReference] = useState<StorageFile>();
  const [job, setJob] = useState(() => sessionStorage.getItem(key));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [retry, setRetry] = useState<GenerationInput>();
  const field = React.useRef<HTMLTextAreaElement>(null);
  const busy = !!job || sending;
  useEffect(() => {
    const controller = new AbortController();
    dispatch(createFetchFiles.request({ path: 'images' }));
    api
      .generationConfig()
      .then((result) => {
        if (!controller.signal.aborted) setEnabled(result.enabled);
      })
      .catch(() => {
        if (!controller.signal.aborted) setEnabled(false);
      });
    return () => {
      controller.abort();
    };
  }, [dispatch, uid]);
  useEffect(() => {
    if (!job || !enabled) return undefined;
    const controller = new AbortController();
    const poll = async (failures = 0): Promise<void> => {
      const later = (count: number) => {
        const cancel = () => window.clearTimeout(timer);
        const timer = window.setTimeout(() => {
          controller.signal.removeEventListener('abort', cancel);
          void poll(count);
        }, 2000);
        controller.signal.addEventListener('abort', cancel, { once: true });
      };
      const finish = () => {
        sessionStorage.removeItem(key);
        setJob(null);
      };

      try {
        const result = await api.imageJob(job);
        if (controller.signal.aborted) return;

        if (result.status === 'completed' && result.item) {
          const { item } = result;
          dispatch(createMergeMediaUrls({ [item.mediaRef]: item.downloadUrl }));
          dispatch(createFile(mediaItemToStorageFile(item)));
          setMessage('Saved. Drag the image onto the canvas.');
          setReference(undefined);
          setPrompt('');
          finish();
          return;
        }
        if (result.status === 'failed') {
          setError(
            'Could not create this image. Try a different description or reference.',
          );
          finish();
          return;
        }
      } catch (e) {
        if (controller.signal.aborted) return;

        if ((e as ApiError).status === 404 || failures >= 3) {
          setError(
            'Could not check progress. Reopen your images before starting another request.',
          );
          setJob(null);
          if ((e as ApiError).status === 404) sessionStorage.removeItem(key);
          return;
        }
        later(failures + 1);
        return;
      }
      later(0);
    };
    void poll();
    return () => {
      controller.abort();
    };
  }, [dispatch, enabled, job, key]);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !prompt.trim()) return;
    setMessage('');
    setError('');
    setSending(true);
    const input = {
      prompt: prompt.trim(),
      style,
      transparent,
      referenceAssetId: reference?.id,
    };
    const requestId =
      retry &&
      retry.prompt === input.prompt &&
      retry.style === style &&
      retry.transparent === transparent &&
      retry.referenceAssetId === reference?.id
        ? retry.requestId
        : v4();
    const body = { ...input, requestId };
    setRetry(body);
    try {
      const { jobId } = await api.generateImage(body);
      sessionStorage.setItem(key, jobId);
      setJob(jobId);
      setRetry(undefined);
    } catch (e) {
      const { status } = e as ApiError;
      setError(
        status === 429
          ? 'Daily image limit reached. Try again tomorrow.'
          : status === 503
          ? 'Generation is unavailable. You can still upload images.'
          : 'Could not start generation. Try again.',
      );
    } finally {
      setSending(false);
    }
  };
  return (
    <Box
      id="image-library"
      width={storageImageWidth}
      height={heightExpression ? 'calc(' + heightExpression + ')' : '100%'}
      style={{ position: 'absolute', overflowY: 'auto', whiteSpace: 'normal' }}
      {...events}
    >
      {enabled && (
        <Box p={2}>
          <form
            onSubmit={submit}
            style={{ display: 'flex', flexDirection: 'column' }}
          >
            <Typography variant="h6">
              {reference ? 'Refine image' : 'Create an image'}
            </Typography>
            {reference && (
              <Box display="flex" alignItems="center">
                <img
                  src={reference.downloadUrl}
                  width={56}
                  alt={reference.customMetadata.name}
                />
                <Button disabled={busy} onClick={() => setReference(undefined)}>
                  Clear reference
                </Button>
              </Box>
            )}
            <TextField
              inputRef={field}
              id="image-prompt"
              required
              fullWidth
              multiline
              rows={2}
              variant="outlined"
              margin="normal"
              label={
                reference ? 'Describe your changes' : 'Describe your image'
              }
              placeholder="A fox carrying a lantern"
              inputProps={{ maxLength: 1000, 'data-private': 'redact' }}
              value={prompt}
              disabled={busy}
              onChange={(event) => setPrompt(event.target.value)}
            />
            <TextField
              id="image-style"
              margin="dense"
              select
              fullWidth
              variant="outlined"
              label="Style"
              SelectProps={{ native: true }}
              InputLabelProps={{ shrink: true }}
              value={style}
              disabled={busy}
              onChange={(event) => setStyle(event.target.value)}
            >
              <option value="storybook">Storybook</option>
              <option value="watercolor">Watercolor</option>
              <option value="flat">Flat illustration</option>
              <option value="realistic">Realistic</option>
            </TextField>
            <FormControlLabel
              control={
                <Checkbox
                  color="primary"
                  checked={transparent}
                  disabled={busy}
                  onChange={(event) => setTransparent(event.target.checked)}
                />
              }
              label="Transparent background"
            />
            <Box mb={1}>
              <Typography variant="caption">
                Your prompt and selected image go to OpenAI.
              </Typography>
            </Box>
            <Button
              fullWidth
              variant="contained"
              color="primary"
              type="submit"
              disabled={busy || !prompt.trim()}
            >
              {busy
                ? 'Creating…'
                : reference
                ? 'Create variation'
                : 'Generate image'}
            </Button>
            <Typography role="status" variant="body2">
              {busy ? 'You can keep editing while you wait.' : message}
            </Typography>
            {error && (
              <Typography role="alert" color="error" variant="body2">
                {error}
              </Typography>
            )}
          </form>
        </Box>
      )}
      <Box p={2}>
        <Typography variant="h6">My images</Typography>
        <Link to={urlJoin(absoluteRootPaths.images, secondaryPaths.upload)}>
          {!loading && !files.length
            ? 'Upload your first images'
            : 'Upload images'}
        </Link>
      </Box>
      {files.map((file) => (
        <Box key={file.id} mb={2} textAlign="center">
          <ImageBlock
            downloadUrl={file.downloadUrl}
            mediaRef={file.mediaRef}
            name={file.customMetadata.name}
            height={file.customMetadata.height}
            width={file.customMetadata.width}
            thumbnailWidth={storageImageWidthMinusScroll}
          />
          {enabled &&
            ['image/png', 'image/jpeg', 'image/webp'].includes(
              file.contentType,
            ) && (
              <Button
                disabled={busy}
                aria-label={'Refine ' + file.customMetadata.name}
                onClick={() => {
                  setReference(file);
                  setMessage('');
                  setError('');
                  field.current?.focus();
                }}
              >
                Refine
              </Button>
            )}
        </Box>
      ))}
    </Box>
  );
};
export default Images;
