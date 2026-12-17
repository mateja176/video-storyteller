import { act, fireEvent, render } from '@testing-library/react';
import React from 'react';
import { putString } from 'rxfire/storage';
import { Subject } from 'rxjs';
import { readFileAsDataUrl } from 'utils/files';
import { useAudioUpload } from './useAudioUpload';

jest.mock('services', () => ({
  firebase: { storage: () => ({ ref: jest.fn() }) },
}));
jest.mock('rxfire/storage', () => ({ putString: jest.fn() }));
jest.mock('utils/files', () => ({
  ...jest.requireActual('utils/files'),
  readFileAsDataUrl: jest.fn(),
}));

const audio = new File(['audio data'], 'track.wav', { type: 'audio/wav' });
const emptyAudio = new File([], 'empty.wav', { type: 'audio/wav' });
const oversizedAudio = new File(['audio data'], 'huge.wav', {
  type: 'audio/wav',
});
Object.defineProperty(oversizedAudio, 'size', { value: 50 * 1024 * 1024 + 1 });
const unsupported = new File(['text'], 'notes.txt', { type: 'text/plain' });
const mockPut = putString as jest.Mock;
const mockRead = readFileAsDataUrl as jest.Mock;

const UploadProbe = () => {
  const { selectAudio, uploadError, uploadPercentage } = useAudioUpload(
    'owner',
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
  mockPut.mockReset();
  mockRead.mockReset().mockResolvedValue('data:audio/wav;base64,dGVzdA==');
});

it('ignores empty drops and rejects invalid audio before reading it', () => {
  const { getByText, getByRole } = render(<UploadProbe />);
  fireEvent.click(getByText('Empty drop'));
  expect(getByRole('status')).toBeEmpty();
  fireEvent.click(getByText('Unsupported'));
  expect(getByRole('status')).toHaveTextContent('unsupported file type');
  expect(getByRole('status')).toHaveTextContent('50 MiB');
  fireEvent.click(getByText('Empty and oversized'));
  expect(getByRole('status')).toHaveTextContent('empty.wav is empty');
  expect(getByRole('status')).toHaveTextContent(
    'huge.wav exceeds the 50 MiB limit.',
  );
  expect(mockRead).not.toHaveBeenCalled();
});

it('uploads valid audio from a mixed selection and allows retry after a failed upload', async () => {
  const failed = new Subject();
  const retried = new Subject();
  mockPut.mockReturnValueOnce(failed).mockReturnValueOnce(retried);
  const { getByText, getByRole } = render(<UploadProbe />);
  const choose = getByText('Choose audio');

  await act(async () => {
    fireEvent.click(getByText('Mixed drop'));
  });
  expect(getByRole('status')).toHaveTextContent('unsupported file type');
  expect(choose).toBeDisabled();
  expect(mockRead).toHaveBeenCalledTimes(1);
  expect(mockRead).toHaveBeenCalledWith(audio);
  expect(mockPut).toHaveBeenCalledTimes(1);
  act(() => failed.next({ bytesTransferred: 1, totalBytes: 2 }));
  expect(getByText('50%')).toBeInTheDocument();
  await act(async () => {
    failed.error(new Error('upload failed'));
  });

  expect(choose).toBeEnabled();
  expect(getByRole('status')).toHaveTextContent(
    'Choose the audio file again to retry.',
  );
  expect(getByText('idle')).toBeInTheDocument();

  await act(async () => {
    fireEvent.click(choose);
  });
  expect(getByRole('status')).toBeEmpty();
  expect(mockPut).toHaveBeenCalledTimes(2);
  act(() => retried.next({ bytesTransferred: 2, totalBytes: 2 }));
  expect(choose).toBeDisabled();
  await act(async () => {
    retried.complete();
  });
  expect(choose).toBeEnabled();
});

it('resets progress after a file-read error and lets the user choose the same audio again', async () => {
  mockRead.mockRejectedValueOnce(new Error('read failed'));
  const retried = new Subject();
  mockPut.mockReturnValue(retried);
  const { getByText, getByRole } = render(<UploadProbe />);
  const choose = getByText('Choose audio');

  await act(async () => {
    fireEvent.click(choose);
  });
  expect(getByRole('status')).toHaveTextContent(
    'Could not read track.wav. Choose the audio file again to retry.',
  );
  expect(choose).toBeEnabled();
  expect(getByText('idle')).toBeInTheDocument();
  expect(mockPut).not.toHaveBeenCalled();

  await act(async () => {
    fireEvent.click(choose);
  });
  expect(mockPut).toHaveBeenCalledTimes(1);
  await act(async () => {
    retried.complete();
  });
  expect(choose).toBeEnabled();
});
