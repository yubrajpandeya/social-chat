export const socialMediaTypes = {
  image: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
  video: ['video/mp4'],
  audio: ['audio/ogg', 'audio/mpeg', 'audio/aac', 'audio/mp4'],
  document: ['application/pdf'],
} as const;

export type SocialUploadKind = keyof typeof socialMediaTypes;

export function isSocialUploadKind(value: unknown): value is SocialUploadKind {
  return typeof value === 'string' && Object.hasOwn(socialMediaTypes, value);
}

export function supportsSocialUpload(kind: SocialUploadKind, mime: string) {
  return (socialMediaTypes[kind] as readonly string[]).includes(mime);
}
