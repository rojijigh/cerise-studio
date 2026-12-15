import type { PlatformServices } from './types.ts';

// Session-only credentials. Never put a personal key in a Vite environment variable,
// a URL, localStorage, IndexedDB, a commit, or an application server.
let key = '';
let remaining = 0;

export function configureGemini(value: string, requests: number): void {
  key = value.trim();
  remaining = key ? Math.min(40, Math.max(0, Math.floor(requests) || 0)) : 0;
}
export function geminiStatus(): { connected: boolean; remaining: number } {
  return { connected: !!key, remaining };
}

function reserve(): string {
  if (!key) throw new Error('Google API key required. Open the Gemini settings in Split.');
  if (remaining < 1) throw new Error('Session request limit reached. Authorise more Google requests in Gemini settings.');
  remaining--;
  return key;
}

function blobUrl(blob: Blob): string {
  return URL.createObjectURL(blob);
}

async function readBlob(url: string): Promise<Blob> {
  if (!url.startsWith('blob:' + location.origin + '/')) throw new Error('Only local reference images are supported.');
  const response = await fetch(url);
  if (!response.ok) throw new Error('Could not read local image.');
  return response.blob();
}

async function encode(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = String(reader.result);
      resolve(data.slice(data.indexOf(',') + 1));
    };
    reader.onerror = () => reject(new Error('Could not encode image.'));
    reader.readAsDataURL(blob);
  });
}

type ImagePart = { inlineData?: { data?: string; mimeType?: string }; thought?: boolean };
type GoogleResponse = { candidates?: { content?: { parts?: ImagePart[] }; finishReason?: string }[]; promptFeedback?: { blockReason?: string } };

function errorMessage(status: number): string {
  if (status === 429) return 'Google rate limit or quota reached. Check Google AI Studio usage and try later.';
  if (status === 401 || status === 403) return 'Google rejected the API key or model access. Check key permissions and Google billing.';
  if (status === 400) return 'Google rejected the image request. Check the model availability and image configuration.';
  if (status === 404) return 'Nano Banana 3 is not available to this Google API project.';
  return 'Google API request failed (HTTP ' + status + ').';
}

export const geminiAI: Partial<PlatformServices['ai']> = {
  createImageTopic: async () => crypto.randomUUID(),
  uploadReference: async (blob) => blobUrl(blob),
  fetchGeneratedBlob: readBlob,
  generatedImageUrl: (url) => url,
  // No hidden paid calls. Automatic detection of extra accessories is not enabled yet.
  detectParts: async () => [],
  fetchImagePricing: async () => null,
  generateImage: async (req, opts) => {
    const parts: ({ text: string } | { inlineData: { mimeType: string; data: string } })[] = [{ text: req.prompt }];
    for (const url of req.imageUrls ?? []) {
      const blob = await readBlob(url);
      parts.push({ inlineData: { mimeType: blob.type || 'image/png', data: await encode(blob) } });
    }
    opts?.signal?.throwIfAborted();
    const token = reserve();
    const transparent = req.prompt.startsWith('Output ONE transparent PNG layer');
    const generationConfig = {
      responseModalities: ['IMAGE'],
      imageConfig: {
        ...(req.aspectRatio ? { aspectRatio: req.aspectRatio } : {}),
        imageSize: req.resolution ?? '1K',
        ...(transparent ? { background: 'TRANSPARENT' } : {}),
      },
    };
    opts?.onStatus?.('running');
    const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': token },
      body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig }),
      signal: opts?.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    }).catch((e: unknown) => {
      if (opts?.signal?.aborted) throw e;
      throw new Error('Google network request failed or was blocked by the browser. The request may have reached Google; check usage before retrying.');
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { error?: { status?: unknown; message?: unknown } } | null;
      const redact = (value: string) => value.split(token).join('[redacted]').replace(/AIza[A-Za-z0-9_-]{20,}/g, '[redacted]').replace(/https?:\/\/[^\s]+/g, '[link]').slice(0, 900);
      const detail = typeof payload?.error?.message === 'string' ? redact(payload.error.message) : '';
      const code = typeof payload?.error?.status === 'string' ? redact(payload.error.status) : '';
      throw new Error('Google API HTTP ' + response.status + (code ? ' ' + code : '') + ': ' + errorMessage(response.status) + (detail ? ' Details: ' + detail : ''));
    }
    const result = await response.json() as GoogleResponse;
    const part = result.candidates?.flatMap(c => c.content?.parts ?? []).find(p => !p.thought && p.inlineData?.data);
    if (!part?.inlineData?.data) {
      const enumValue = (v: unknown) => typeof v === 'string' && /^[A-Z_0-9]{1,80}$/.test(v) ? v : 'UNKNOWN';
      const finish = result.candidates?.map(c => enumValue(c.finishReason)).join(', ') || 'no candidates';
      const block = result.promptFeedback?.blockReason ? '; prompt block: ' + enumValue(result.promptFeedback.blockReason) : '';
      throw new Error('Google returned no image; finish reason: ' + finish + block + '. The request may still have been billed.');
    }
    const raw = atob(part.inlineData.data);
    const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
    const type = part.inlineData.mimeType || 'image/png';
    if (transparent && type !== 'image/png') throw new Error('Google returned a non-PNG layer; please inspect before retrying.');
    const url = blobUrl(new Blob([bytes], { type }));
    return { generationId: crypto.randomUUID(), url };
  },
};
