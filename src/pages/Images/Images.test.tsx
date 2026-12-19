import { fireEvent, render } from '@testing-library/react';
import React from 'react';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { createStore } from 'redux';
import { api } from 'services';
import { reducer } from 'store';
import Images from './Images';

const renderImages = () =>
  render(
    <Provider store={createStore(reducer)}>
      <MemoryRouter>
        <Images />
      </MemoryRouter>
    </Provider>,
  );

afterEach(() => {
  jest.restoreAllMocks();
  sessionStorage.clear();
});

it('keeps uploads available if generation configuration fails', async () => {
  jest.spyOn(api, 'generationConfig').mockRejectedValue(new Error('offline'));
  const view = renderImages();
  expect(await view.findByRole('link', { name: /upload/i })).toHaveAttribute(
    'href',
    '/images/upload',
  );
  expect(view.queryByText('Generate image')).toBeNull();
});

it('keeps the prompt and request ID across ambiguous retries and explains quotas', async () => {
  jest.spyOn(api, 'generationConfig').mockResolvedValue({ enabled: true });
  const submit = jest
    .spyOn(api, 'generateImage')
    .mockRejectedValueOnce(new Error('offline'))
    .mockRejectedValueOnce({ status: 429 });
  const view = renderImages();
  const button = await view.findByRole('button', { name: /generate image/i });
  expect(button).toBeDisabled();
  const field = view.getByLabelText(/Describe your image/);
  fireEvent.change(field, { target: { value: 'a fox' } });
  fireEvent.click(button);
  await view.findByText(/Could not start generation/);
  fireEvent.click(button);
  await view.findByText(/Daily image limit reached/);
  expect(submit.mock.calls[1][0]).toEqual(submit.mock.calls[0][0]);
  expect(field).toHaveValue('a fox');
});
