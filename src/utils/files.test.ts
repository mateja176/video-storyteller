import { validateMediaFile } from './files';

it.each([
  { kind: 'image' as const, type: 'image/svg+xml', maxMiB: 20 },
  { kind: 'audio' as const, type: 'audio/x-wav', maxMiB: 50 },
])('enforces the $kind upload boundaries', ({ kind, type, maxMiB }) => {
  const maxBytes = maxMiB * 1024 * 1024;
  const file = { name: 'sample', type, size: maxBytes };

  expect(validateMediaFile(file, kind)).toBeNull();
  expect(validateMediaFile({ ...file, size: 1 }, kind)).toBeNull();
  expect(validateMediaFile({ ...file, size: 0 }, kind)).toContain('empty');
  expect(validateMediaFile({ ...file, size: maxBytes + 1 }, kind)).toContain(
    `${maxMiB} MiB`,
  );
  expect(validateMediaFile({ ...file, type: `${kind}/` }, kind)).toContain(
    'unsupported',
  );
  expect(validateMediaFile({ ...file, type: '' }, kind)).toContain(
    'unsupported',
  );
  expect(validateMediaFile({ ...file, type: 'text/plain' }, kind)).toContain(
    'unsupported',
  );
  expect(validateMediaFile({ ...file, type: `${kind}/-bad` }, kind)).toContain(
    'unsupported',
  );
  expect(validateMediaFile({ ...file, type: `${kind}/WAV` }, kind)).toContain(
    'unsupported',
  );
});
