import type { MessageLinkPreview } from '@lib/socket';
import { postSignedJson, type SessionAuth } from './session-auth';

export async function fetchLinkPreview(url: string, auth: SessionAuth): Promise<MessageLinkPreview | null> {
  const response = await postSignedJson(auth, '/api/link-preview', { url });

  if (!response.ok) {
    return null;
  }

  return (await response.json()) as MessageLinkPreview;
}

export async function fetchLinkPreviewImageBlob(imageUrl: string, auth: SessionAuth): Promise<Blob | null> {
  const response = await postSignedJson(auth, '/api/link-preview/image', { url: imageUrl });

  if (!response.ok) {
    return null;
  }

  return response.blob();
}
