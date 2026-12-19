import { saveImage } from '../generation.ts';
import type { Job, Generation } from '../generation.ts';
import type { MediaStore } from '../ports.ts';
import { codexImage } from './codex.ts';

const fixture = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAIAAABt+uBvAAAA2ElEQVR4nO3QAQmAQAAEwS9jMuMbQhu4KMg/OMsFOGZs+2E3G9MfLD5AgAABArTwAL0FOn8WoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAosdABggQIEDzBwgQoE93Aermq0cl/B04AAAAAElFTkSuQmCC',
  'base64',
);

export function localGeneration(
  media: MediaStore,
  mode: 'codex' | 'fixture',
): Generation {
  const jobs = new Map<string, Job>();
  let busy = false;
  return {
    async get(owner, id) {
      return jobs.get(owner + ':' + id);
    },
    async submit(owner, input) {
      const key = owner + ':' + input.requestId;
      const existing = jobs.get(key);
      if (existing) return existing;
      if (busy) return 'busy';
      busy = mode === 'codex';
      const job: Job = { status: 'queued' };
      jobs.set(key, job);
      const bytes =
        mode === 'codex'
          ? codexImage(media, owner, input)
          : Promise.resolve(fixture);
      void bytes
        .then((image) => saveImage(media, owner, image))
        .then(
          (assetId) => jobs.set(key, { status: 'completed', assetId }),
          () => jobs.set(key, { status: 'failed' }),
        )
        .finally(() => {
          busy = false;
        });
      return job;
    },
  };
}
