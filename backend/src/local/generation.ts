import { saveImage } from '../generation.ts';
import type { Job, Generation } from '../generation.ts';
import type { MediaStore } from '../ports.ts';
export function localGeneration(media: MediaStore): Generation {
  const jobs = new Map<string, Job>();
  return {
    async get(owner, id) {
      return jobs.get(owner + ':' + id);
    },
    async submit(owner, input) {
      const key = owner + ':' + input.requestId;
      const existing = jobs.get(key);
      if (existing) return existing;
      const job: Job = { status: 'queued' };
      jobs.set(key, job);
      const bytes = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAIAAABt+uBvAAAA2ElEQVR4nO3QAQmAQAAEwS9jMuMbQhu4KMg/OMsFOGZs+2E3G9MfLD5AgAABArTwAL0FOn8WoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAIkARoAhQBCgCFAGKAEWAosdABggQIEDzBwgQoE93Aermq0cl/B04AAAAAElFTkSuQmCC',
        'base64',
      );
      void saveImage(media, owner, bytes).then(
        (assetId) => jobs.set(key, { status: 'completed', assetId }),
        () => jobs.set(key, { status: 'failed' }),
      );
      return job;
    },
  };
}
