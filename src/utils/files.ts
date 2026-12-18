export const getFileName = (src: string) => {
  const name = src.slice(src.lastIndexOf('/') + 1);
  const extension = name.lastIndexOf('.');
  return extension > 0 ? name.slice(0, extension) : name;
};

// Match the byte limits and media type patterns in the AWS API media contract.
export const mediaUploadLimits = { image: 20, audio: 50 };

export const validateMediaFile = (
  file: Pick<File, 'name' | 'type' | 'size'>,
  kind: keyof typeof mediaUploadLimits,
) => {
  const maxMiB = mediaUploadLimits[kind];
  const limit = `Choose a nonempty ${kind} file up to ${maxMiB} MiB.`;
  const contentType = new RegExp(`^${kind}/[a-z0-9][a-z0-9.+_-]*$`);

  if (!file.size) return `${file.name} is empty. ${limit}`;
  if (file.size > maxMiB * 1024 * 1024) {
    return `${file.name} exceeds the ${maxMiB} MiB limit.`;
  }
  if (!contentType.test(file.type)) {
    return `${file.name} has an unsupported file type. ${limit}`;
  }
  return null;
};

export const readFileAsDataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(String(reader.result)));
    reader.addEventListener('error', reject);
    reader.addEventListener('abort', reject);
    reader.readAsDataURL(file);
  });
