import { createMuiTheme, ThemeProvider } from '@material-ui/core';
import { act, fireEvent, render } from '@testing-library/react';
import React from 'react';
import { Provider } from 'react-redux';
import { createStore } from 'redux';
import { analytics } from 'services';
import { reducer } from 'store';
import Upload from './Upload';

beforeEach(() => {
  jest.spyOn(analytics, 'logEvent').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

const renderUpload = () =>
  render(
    <Provider store={createStore(reducer)}>
      <ThemeProvider theme={createMuiTheme()}>
        <Upload />
      </ThemeProvider>
    </Provider>,
  );

it('reads only valid images in a mixed selection, documents the limit, and lets the user add another', async () => {
  const { container, getByAltText, getByRole, getByText } = renderUpload();
  const input = container.querySelector<HTMLInputElement>('input[type=file]')!;
  const read = jest.spyOn(FileReader.prototype, 'readAsDataURL');
  const image = new File(['image data'], 'scene.png', { type: 'image/png' });
  const empty = new File([], 'blank.png', { type: 'image/png' });
  const oversized = new File(['image data'], 'huge.png', { type: 'image/png' });
  Object.defineProperty(oversized, 'size', { value: 20 * 1024 * 1024 + 1 });
  const unsupported = new File(['text'], 'notes.txt', { type: 'text/plain' });

  const chooseImages = async (files: File[]) => {
    const readers = read.mock.instances as unknown as FileReader[];
    const previousReads = readers.length;
    await act(async () => {
      fireEvent.change(input, { target: { files } });
      await Promise.all(
        readers.slice(previousReads).map(
          (reader) =>
            new Promise<void>((resolve) =>
              reader.addEventListener('loadend', () => resolve()),
            ),
        ),
      );
    });
  };

  expect(getByText('Images up to 20 MiB each.')).toBeInTheDocument();

  await chooseImages([]);
  expect(read).not.toHaveBeenCalled();

  await chooseImages([image, empty, oversized, unsupported]);

  expect(getByAltText('scene.png')).toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(image);

  const status = getByRole('status');
  expect(status).toHaveAttribute('aria-live', 'polite');
  expect(status).toHaveTextContent('blank.png is empty');
  expect(status).toHaveTextContent('huge.png exceeds the 20 MiB limit.');
  expect(status).toHaveTextContent('notes.txt has an unsupported file type');

  const open = jest.spyOn(input, 'click');
  fireEvent.click(getByText(/add more/i));
  expect(open).toHaveBeenCalledTimes(1);

  const secondImage = new File(['image data'], 'second.png', {
    type: 'image/png',
  });
  await chooseImages([secondImage]);
  expect(getByAltText('second.png')).toBeInTheDocument();
  expect(status).toBeEmptyDOMElement();
  expect(read).toHaveBeenCalledTimes(2);
});

it('shows a retryable error on image read failure and accepts a retry', async () => {
  const { container, getByAltText, getByRole } = renderUpload();
  const input = container.querySelector<HTMLInputElement>('input[type=file]')!;
  const read = jest
    .spyOn(FileReader.prototype, 'readAsDataURL')
    .mockImplementationOnce(() => {
      const readers = read.mock.instances as unknown as FileReader[];
      readers[readers.length - 1].dispatchEvent(new Event('error'));
    });
  const image = new File(['image data'], 'retry.png', { type: 'image/png' });

  await act(async () => {
    fireEvent.change(input, { target: { files: [image] } });
    await Promise.resolve();
  });

  expect(getByRole('status')).toHaveTextContent(
    'Could not read retry.png. Choose the image again to retry.',
  );

  const readers = read.mock.instances as unknown as FileReader[];
  const previousReads = readers.length;
  await act(async () => {
    fireEvent.change(input, { target: { files: [image] } });
    await Promise.all(
      readers.slice(previousReads).map(
        (reader) =>
          new Promise<void>((resolve) =>
            reader.addEventListener('loadend', () => resolve()),
          ),
      ),
    );
  });

  expect(getByAltText('retry.png')).toBeInTheDocument();
  expect(getByRole('status')).toBeEmptyDOMElement();
});
