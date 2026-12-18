import { act, fireEvent, render } from '@testing-library/react';
import { MediaItem } from 'models';
import React from 'react';
import { api, uploadBinaryWithProgress } from 'services';
import { useAudioUpload } from './useAudioUpload';

jest.mock('services', () => ({
  api: {
    createUploadUrl: jest.fn(),
    completeUpload: jest.fn(),
  },
  uploadBinaryWithProgress: jest.fn(),
}));

const audio = new File(['audio data'], 'track.wav', { type: 'audio/wav' });
const emptyAudio = new File([], 'empty.wav', { type: 'audio/wav' });
const oversizedAudio = new File(['audio data'], 'huge.wav', {
  type: 'audio/wav',
});
Object.defineProperty(oversizedAudio, 'size', { value: 50 * 1024 * 1024 + 1 });
const unsupported = new File(['text'], 'notes.txt', { type: 'text/plain' });

const mockCreateUploadUrl = api.createUploadUrl as jest.Mock;
const mockCompleteUpload = api.completeUpload as jest.Mock;
const mockUploadBinary = uploadBinaryWithProgress as jest.Mock;

const completedItem: MediaItem = {
  id: 'audio-1',
  kind: 'audio',
  name: 'track.wav',
  contentType: 'audio/wav',
  size: audio.size,
  mediaRef: 'media://audio/audio-1',
  downloadUrl: 'https://media.example.test/audio-1',
  createdAt: '2026-12-17T18:00:00.000Z',
  updatedAt: '2026-12-17T18:00:00.000Z',
};

const UploadProbe = ({
  onUploaded,
}: {
  onUploaded?: (item: MediaItem) => void;
}) => {
  const { selectAudio, uploadError, uploadPercentage } = useAudioUpload(
    'owner',
    onUploaded,
  );
  return (
    <>
      <button type="button" onClick={() => selectAudio([], [])}>
        Empty drop
      </button>
      <button type="button" onClick={() => selectAudio([], [unsupported])}>
        Unsupported
      </button>
      <button
        type="button"
        onClick={() => selectAudio([emptyAudio, oversizedAudio], [])}
      >
        Empty and oversized
      </button>
      <button
        type="button"
        onClick={() => selectAudio([audio], [unsupported])}
        disabled={uploadPercentage !== null}
      >
        Mixed drop
      </button>
      <button
        type="button"
        onClick={() => selectAudio([audio], [])}
        disabled={uploadPercentage !== null}
      >
        Choose audio
      </button>
      <span>{uploadPercentage === null ? 'idle' : `${uploadPercentage}%`}</span>
      <div role="status">{uploadError}</div>
    </>
  );
};

beforeEach(() => {
  mockCreateUploadUrl.mockReset().mockResolvedValue({
    assetId: 'audio-1',
    kind: 'audio',
    mediaRef: 'media://audio/audio-1',
    uploadUrl: 'https://upload.example.test/audio-1',
    method: 'PUT',
    requiredHeaders: {
      'Content-Type': 'audio/wav',
      'Content-Length': String(audio.size),
    },
    expiresAt: '2026-12-17T18:30:00.000Z',
  });
  mockCompleteUpload.mockReset().mockResolvedValue({ item: completedItem });
  mockUploadBinary.mockReset();
});

it('ignores empty drops and rejects invalid audio before requesting an upload URL', () => {
  const { getByText, getByRole } = render(<UploadProbe />);
  fireEvent.click(getByText('Empty drop'));
  expect(getByRole('status')).toBeEmptyDOMElement();
  fireEvent.click(getByText('Unsupported'));
  expect(getByRole('status')).toHaveTextContent('unsupported file type');
  expect(getByRole('status')).toHaveTextContent('50 MiB');
  fireEvent.click(getByText('Empty and oversized'));
  expect(getByRole('status')).toHaveTextContent('empty.wav is empty');
  expect(getByRole('status')).toHaveTextContent(
    'huge.wav exceeds the 50 MiB limit.',
  );
  expect(mockCreateUploadUrl).not.toHaveBeenCalled();
});

it('uploads valid audio from a mixed selection with progress and allows retry after failure', async () => {
  const controls: {
    progress?: (pct: number) => void;
    resolve?: () => void;
    reject?: (err: Error) => void;
  } = {};

  mockUploadBinary
    .mockImplementationOnce(({ onProgress }) => {
      // eslint-disable-next-line
      controls.progress = onProgress;
      return new Promise<void>((_, reject) => {
        // eslint-disable-next-line
        controls.reject = reject;
      });
    })
    .mockImplementationOnce(({ onProgress }) => {
      // eslint-disable-next-line
      controls.progress = onProgress;
      return new Promise<void>((resolve) => {
        // eslint-disable-next-line
        controls.resolve = resolve;
      });
    });

  const onUploaded = jest.fn();
  const { getByText, getByRole } = render(
    <UploadProbe onUploaded={onUploaded} />,
  );
  const choose = getByText('Choose audio');

  await act(async () => {
    fireEvent.click(getByText('Mixed drop'));
  });
  expect(getByRole('status')).toHaveTextContent('unsupported file type');
  expect(choose).toBeDisabled();
  expect(mockCreateUploadUrl).toHaveBeenCalledTimes(1);
  expect(mockCreateUploadUrl).toHaveBeenCalledWith({
    kind: 'audio',
    filename: 'track.wav',
    contentType: 'audio/wav',
    size: audio.size,
  });
  expect(mockUploadBinary).toHaveBeenCalledTimes(1);

  act(() => {
    if (controls.progress) {
      controls.progress(50);
    }
  });
  expect(getByText('50%')).toBeInTheDocument();

  await act(async () => {
    if (controls.reject) {
      controls.reject(new Error('upload failed'));
    }
  });

  expect(choose).toBeEnabled();
  expect(getByRole('status')).toHaveTextContent(
    'Choose the audio file again to retry.',
  );
  expect(getByText('idle')).toBeInTheDocument();
  expect(onUploaded).not.toHaveBeenCalled();

  await act(async () => {
    fireEvent.click(choose);
  });
  expect(getByRole('status')).toBeEmptyDOMElement();
  expect(mockUploadBinary).toHaveBeenCalledTimes(2);

  act(() => {
    if (controls.progress) {
      controls.progress(100);
    }
  });
  expect(choose).toBeDisabled();

  await act(async () => {
    if (controls.resolve) {
      controls.resolve();
    }
  });
  expect(choose).toBeEnabled();
  expect(mockCompleteUpload).toHaveBeenCalledWith({
    kind: 'audio',
    assetId: 'audio-1',
  });
  expect(onUploaded).toHaveBeenCalledWith(completedItem);
});

it('resets progress after an upload-url error and lets the user choose the same audio again', async () => {
  mockCreateUploadUrl.mockRejectedValueOnce(new Error('network down'));
  mockUploadBinary.mockResolvedValueOnce(undefined);
  const { getByText, getByRole } = render(<UploadProbe />);
  const choose = getByText('Choose audio');

  await act(async () => {
    fireEvent.click(choose);
  });
  expect(getByRole('status')).toHaveTextContent(
    'Could not upload track.wav. Choose the audio file again to retry.',
  );
  expect(choose).toBeEnabled();
  expect(getByText('idle')).toBeInTheDocument();
  expect(mockUploadBinary).not.toHaveBeenCalled();

  await act(async () => {
    fireEvent.click(choose);
  });
  expect(mockUploadBinary).toHaveBeenCalledTimes(1);
  expect(choose).toBeEnabled();
});
