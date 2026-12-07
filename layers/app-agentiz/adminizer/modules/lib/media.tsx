import * as React from 'react';
import { Download, FileText, Loader2, Play, RotateCw, Share2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn, toast } from './ui';

/**
 * Pictures and videos of a task — the files people uploaded and the ones an agent named in its
 * worker directory (`source: 'worker'`, lib/workerFiles.ts).
 *
 * A worker file is pulled from the worker the moment it is first opened, so its first load can take
 * a while or fail with a reason (the worker is offline, the file is gone). Both look the same from
 * an `<img>` — a broken picture — which is why every tile here catches the error and says what is
 * going on, with a retry, instead of leaving a torn-image icon.
 *
 * «Поделиться» is the browser's own share sheet (`navigator.share` with the file), which on an
 * iPhone or Android browser is the system one; a desktop browser without it gets a download.
 */

const PREFIX: string = (window as any).routePrefix ?? '/dashboard';
const TASKS_API = `${PREFIX}/agentiz-tasks`;

export interface MediaAttachment {
  id: string;
  fileName: string;
  mimeType?: string | null;
  sizeBytes: number;
  uploadedByName?: string | null;
  createdAt?: string;
  source?: 'worker';
  available?: boolean;
  unavailableReason?: string;
}

export const attachmentUrl = (id: string, inline = false, retry = 0) =>
  `${TASKS_API}?_method=downloadAttachment&attachmentId=${encodeURIComponent(id)}${inline ? '&inline=1' : ''}${retry ? `&r=${retry}` : ''}`;

export const isImage = (attachment: MediaAttachment) => (attachment.mimeType ?? '').startsWith('image/');
export const isVideo = (attachment: MediaAttachment) => (attachment.mimeType ?? '').startsWith('video/');
export const isAudio = (attachment: MediaAttachment) => (attachment.mimeType ?? '').startsWith('audio/');
export const isMedia = (attachment: MediaAttachment) => isImage(attachment) || isVideo(attachment) || isAudio(attachment);

/** «—» for a worker file nobody opened yet: its size is not known until the bytes arrive. */
export function formatBytes(bytes: number, attachment?: MediaAttachment): string {
  if (!bytes && attachment?.source === 'worker') return 'на воркере';
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / 1024 / 1024).toFixed(1)} МБ`;
}

/** Why the bytes did not come: the server's own message (it names the worker's reason). */
async function failureReason(id: string): Promise<string> {
  try {
    const response = await fetch(attachmentUrl(id, true), { method: 'GET', credentials: 'same-origin' });
    if (response.ok) return '';
    const body = await response.json().catch((): null => null) as { message?: string } | null;
    return body?.message || `HTTP ${response.status}`;
  } catch (error) {
    return (error as Error).message;
  }
}

/** A tile: picture, a frame of the video with a play mark, or a file glyph. */
export function MediaThumb({
  attachment,
  onOpen,
  className,
}: {
  attachment: MediaAttachment;
  onOpen: () => void;
  className?: string;
}) {
  const [retry, setRetry] = React.useState(0);
  const [failed, setFailed] = React.useState<string | null>(null);
  const [loaded, setLoaded] = React.useState(false);
  const pending = attachment.source === 'worker' && !attachment.available && !loaded && !failed;

  const onError = async () => setFailed(await failureReason(attachment.id) || 'не удалось загрузить');

  return (
    <div className={cn('relative overflow-hidden rounded-md border bg-muted', className)}>
      {failed ? (
        <div className="flex size-full flex-col items-center justify-center gap-1 p-2 text-center text-xs text-muted-foreground">
          <span className="line-clamp-3">{failed}</span>
          <Button
            variant="outline"
            size="sm"
            onClick={(event: React.MouseEvent) => { event.stopPropagation(); setFailed(null); setRetry((value) => value + 1); }}
          >
            <RotateCw /> Ещё раз
          </Button>
        </div>
      ) : (
        <button type="button" onClick={onOpen} title={attachment.fileName} className="block size-full">
          {isImage(attachment) && (
            <img
              src={attachmentUrl(attachment.id, true, retry)}
              alt={attachment.fileName}
              loading="lazy"
              onLoad={() => setLoaded(true)}
              onError={() => { void onError(); }}
              className="size-full object-cover"
            />
          )}
          {isVideo(attachment) && (
            <>
              <video
                src={`${attachmentUrl(attachment.id, true, retry)}#t=0.1`}
                preload="metadata"
                muted
                playsInline
                onLoadedData={() => setLoaded(true)}
                onError={() => { void onError(); }}
                className="size-full object-cover"
              />
              <span className="absolute inset-0 flex items-center justify-center">
                <span className="rounded-full bg-black/60 p-2 text-white"><Play className="size-5" /></span>
              </span>
            </>
          )}
          {!isImage(attachment) && !isVideo(attachment) && (
            <span className="flex size-full items-center justify-center text-muted-foreground"><FileText className="size-6" /></span>
          )}
          {pending && (isImage(attachment) || isVideo(attachment)) && (
            <span className="absolute inset-x-0 bottom-0 flex items-center gap-1 bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground">
              <Loader2 className="size-3 animate-spin" /> с воркера…
            </span>
          )}
        </button>
      )}
    </div>
  );
}

/** Shares the file itself where the browser can, otherwise downloads it. */
async function shareAttachment(attachment: MediaAttachment): Promise<void> {
  const nav = navigator as Navigator & { canShare?: (data: ShareData) => boolean };
  try {
    if (nav.share && nav.canShare) {
      const response = await fetch(attachmentUrl(attachment.id, true), { credentials: 'same-origin' });
      if (!response.ok) {
        const body = await response.json().catch((): null => null) as { message?: string } | null;
        throw new Error(body?.message || `HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const file = new File([blob], attachment.fileName, { type: attachment.mimeType || blob.type });
      if (nav.canShare({ files: [file] })) {
        await nav.share({ files: [file], title: attachment.fileName });
        return;
      }
    }
  } catch (error) {
    if ((error as DOMException).name === 'AbortError') return;
    toast.error(`Не удалось поделиться: ${(error as Error).message}`);
    return;
  }
  window.location.href = attachmentUrl(attachment.id);
}

/** The opened file: full picture, a playing video, audio — with download and share. */
export function MediaPreview({
  attachment,
  onClose,
  items,
  onNavigate,
}: {
  attachment: MediaAttachment | null;
  onClose: () => void;
  /** Siblings for ← / → between the pictures of one question. */
  items?: MediaAttachment[];
  onNavigate?: (attachment: MediaAttachment) => void;
}) {
  const [retry, setRetry] = React.useState(0);
  const [failed, setFailed] = React.useState<string | null>(null);
  const [sharing, setSharing] = React.useState(false);
  React.useEffect(() => { setFailed(null); setRetry(0); }, [attachment?.id]);

  const index = attachment && items ? items.findIndex((item) => item.id === attachment.id) : -1;
  const step = (delta: number) => {
    if (!items || index < 0 || !onNavigate) return;
    onNavigate(items[(index + delta + items.length) % items.length]);
  };
  const onError = async () => { if (attachment) setFailed(await failureReason(attachment.id) || 'не удалось загрузить'); };
  const canShare = typeof navigator !== 'undefined' && 'share' in navigator;

  return (
    <Dialog open={attachment !== null} onOpenChange={(open: boolean) => { if (!open) onClose(); }}>
      <DialogContent
        className="max-w-5xl"
        onKeyDown={(event: React.KeyboardEvent) => {
          if (event.key === 'ArrowRight') step(1);
          if (event.key === 'ArrowLeft') step(-1);
        }}
      >
        <DialogHeader>
          <DialogTitle className="truncate pr-6">
            {attachment?.fileName}
            {items && items.length > 1 && index >= 0 && (
              <span className="ml-2 text-sm font-normal text-muted-foreground">{index + 1} из {items.length}</span>
            )}
          </DialogTitle>
        </DialogHeader>
        {attachment && (
          <div className="flex min-h-40 items-center justify-center">
            {failed ? (
              <div className="space-y-2 text-center text-sm text-muted-foreground">
                <p>{failed}</p>
                <Button variant="outline" size="sm" onClick={() => { setFailed(null); setRetry((value) => value + 1); }}>
                  <RotateCw /> Ещё раз
                </Button>
              </div>
            ) : isImage(attachment) ? (
              <img
                key={retry}
                src={attachmentUrl(attachment.id, true, retry)}
                alt={attachment.fileName}
                onError={() => { void onError(); }}
                className="max-h-[75vh] w-full object-contain"
              />
            ) : isVideo(attachment) ? (
              <video
                key={retry}
                src={attachmentUrl(attachment.id, true, retry)}
                controls
                autoPlay
                playsInline
                onError={() => { void onError(); }}
                className="max-h-[75vh] w-full bg-black"
              />
            ) : isAudio(attachment) ? (
              <audio key={retry} src={attachmentUrl(attachment.id, true, retry)} controls onError={() => { void onError(); }} className="w-full" />
            ) : (
              <p className="text-sm text-muted-foreground">Предпросмотра нет — скачайте файл.</p>
            )}
          </div>
        )}
        {attachment?.source === 'worker' && !failed && (
          <p className="text-xs text-muted-foreground">
            Файл лежит в папке проекта на воркере; сервер держит копию пару дней и подтянет её снова, когда понадобится.
          </p>
        )}
        {attachment && (
          <div className="flex flex-wrap justify-end gap-2">
            {items && items.length > 1 && (
              <>
                <Button variant="outline" size="sm" onClick={() => step(-1)}>←</Button>
                <Button variant="outline" size="sm" onClick={() => step(1)}>→</Button>
              </>
            )}
            {canShare && (
              <Button
                variant="outline"
                size="sm"
                disabled={sharing}
                onClick={async () => { setSharing(true); await shareAttachment(attachment); setSharing(false); }}
              >
                {sharing ? <Loader2 className="animate-spin" /> : <Share2 />} Поделиться
              </Button>
            )}
            <Button asChild variant="outline" size="sm">
              <a href={attachmentUrl(attachment.id)}><Download /> Скачать</a>
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** A grid of tiles that opens one preview with ← / → between them. */
export function MediaGallery({ attachments, className }: { attachments: MediaAttachment[]; className?: string }) {
  const [open, setOpen] = React.useState<MediaAttachment | null>(null);
  if (!attachments.length) return null;
  return (
    <>
      <div className={cn('grid grid-cols-2 gap-2 sm:grid-cols-3', className)}>
        {attachments.map((attachment) => (
          <figure key={attachment.id} className="min-w-0 space-y-1">
            <MediaThumb attachment={attachment} onOpen={() => setOpen(attachment)} className="aspect-video w-full" />
            <figcaption className="truncate text-xs text-muted-foreground" title={attachment.fileName}>{attachment.fileName}</figcaption>
          </figure>
        ))}
      </div>
      <MediaPreview attachment={open} onClose={() => setOpen(null)} items={attachments} onNavigate={setOpen} />
    </>
  );
}
