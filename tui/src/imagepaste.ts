import type { ImageAttachment } from "./messages";
import { focusPrompt, pushSystemMessage, type RenderState } from "./state";
import { theme } from "./theme";

export interface ImageProgress {
  mediaType?: string;
  sizeBytes?: number;
  receivedBytes?: number;
}

export interface ImagePasteSink {
  progress(info: ImageProgress): void;
  finish(image: ImageAttachment | null, error?: string): void;
}

interface LoadingImage extends ImageProgress {
  done: Promise<ImageAttachment | null>;
}

export type PromptImage = ImageAttachment | LoadingImage;
export const imagesReady = (images: PromptImage[]): images is ImageAttachment[] =>
  images.every(image => "base64" in image);

/** Reserve the position at paste time. A removed or replaced slot stays gone. */
export function beginImagePaste(state: RenderState, mediaType: string | undefined, render: () => void): ImagePasteSink {
  const { promise, resolve } = Promise.withResolvers<ImageAttachment | null>();
  const slot: LoadingImage = { mediaType, done: promise };
  state.pendingImages.push(slot);
  focusPrompt(state);
  return {
    progress(info) {
      if (!state.pendingImages.includes(slot)) return;
      Object.assign(slot, info);
      render();
    },
    finish(image, error) {
      const index = state.pendingImages.indexOf(slot);
      resolve(index < 0 ? null : image);
      if (index < 0) return;
      if (image) state.pendingImages[index] = image;
      else state.pendingImages.splice(index, 1);
      if (error) pushSystemMessage(state, `✗ ${error}`, theme.error);
      render();
    },
  };
}

/** Enter may race the transfer. Never send a partial, edited or redirected draft. */
export async function submitAfterPaste(state: RenderState, submit: () => void): Promise<void> {
  const { convId, inputBuffer, pendingImages, provider, model } = state;
  const images = await Promise.all(pendingImages.map(image => "done" in image ? image.done : image));
  if (state.pendingImages === pendingImages && pendingImages.length === images.length
    && images.every((image, i) => image && image === pendingImages[i])
    && state.convId === convId && state.inputBuffer === inputBuffer && state.provider === provider && state.model === model
    && !state.sshConnecting && !state.queuePrompt && state.panelFocus === "chat" && state.chatFocus === "prompt") {
    submit();
  }
}
