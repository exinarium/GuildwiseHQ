import type { ReelsCheck, VideoFileRejection } from '@aom/shared';
import { VIDEO_FILE_REJECTIONS } from '@aom/shared';

/** Which file Instagram refused. A re-render rewrites the render row, so `finishedAt` changes and a new file never matches. */
export interface ArtifactFingerprint {
  renderId: string;
  finishedAt: string | null;
  bytes: number;
}

/** `social_shares.detail.fileRejection` of the Instagram share: the file was refused while Instagram processed it. */
export interface FileRejection {
  kind: VideoFileRejection;
  artifact: ArtifactFingerprint;
  /** ProcessingFailedError answers for this artifact (0: the new file failed the check before it was sent). */
  rejections: number;
  at: string;
  error: string;
  check: ReelsCheck | null;
}

export const isoOrNull = (d: unknown): string | null =>
  d instanceof Date ? d.toISOString() : typeof d === 'string' ? new Date(d).toISOString() : null;

/** The record out of the jsonb, or undefined when there is none (old rows) or it is not shaped like one. */
export function readFileRejection(detail: unknown): FileRejection | undefined {
  const r = (detail as { fileRejection?: Partial<FileRejection> } | null | undefined)?.fileRejection;
  if (!r || typeof r !== 'object') return undefined;
  if (!VIDEO_FILE_REJECTIONS.includes(r.kind as VideoFileRejection)) return undefined;
  const a = r.artifact;
  if (!a || typeof a.renderId !== 'string' || typeof a.bytes !== 'number') return undefined;
  return {
    kind: r.kind as VideoFileRejection,
    artifact: { renderId: a.renderId, finishedAt: a.finishedAt ?? null, bytes: a.bytes },
    rejections: typeof r.rejections === 'number' ? r.rejections : 1,
    at: String(r.at ?? ''),
    error: String(r.error ?? ''),
    check: r.check ?? null,
  };
}

export function sameArtifact(a: ArtifactFingerprint, b: ArtifactFingerprint): boolean {
  return !!a.finishedAt && a.renderId === b.renderId && a.finishedAt === b.finishedAt && a.bytes === b.bytes;
}

/** "edit list present (vide); moov not at start" */
export function rejectionReasons(r: FileRejection): string {
  const failed = r.check?.failed ?? [];
  return failed.length > 0 ? failed.map((f) => f.message).join('; ') : r.error;
}

/** `social_shares.detail.igFallback`: the strict Reels copy made after Instagram refused the original. */
export interface IgFallback {
  /** The original it was made from. */
  artifact: ArtifactFingerprint;
  /** Relative to AOM_VIDEO_DIR; null once removed. */
  file: string | null;
  status: 'made' | 'accepted' | 'refused' | 'transcode_failed';
  at: string;
  bytes: number | null;
  videoKbps: number | null;
  passes: number;
  sizeOk: boolean;
  audioVideoDeltaS: number | null;
  warnings: string[];
  check: ReelsCheck | null;
  original: { error: string; diagnosis: unknown | null };
  copy?: { error: string; diagnosis: unknown | null };
  deskItemId?: string;
  removedAt?: string;
}

const IG_FALLBACK_STATUS = ['made', 'accepted', 'refused', 'transcode_failed'];

export function readIgFallback(detail: unknown): IgFallback | undefined {
  const r = (detail as { igFallback?: Partial<IgFallback> } | null | undefined)?.igFallback;
  if (!r || typeof r !== 'object') return undefined;
  if (!IG_FALLBACK_STATUS.includes(r.status as string)) return undefined;
  const a = r.artifact;
  if (!a || typeof a.renderId !== 'string' || typeof a.bytes !== 'number') return undefined;
  const err = (v: unknown) => ({
    error: String((v as { error?: unknown } | undefined)?.error ?? ''),
    diagnosis: (v as { diagnosis?: unknown } | undefined)?.diagnosis ?? null,
  });
  return {
    artifact: { renderId: a.renderId, finishedAt: a.finishedAt ?? null, bytes: a.bytes },
    file: typeof r.file === 'string' ? r.file : null,
    status: r.status as IgFallback['status'],
    at: String(r.at ?? ''),
    bytes: typeof r.bytes === 'number' ? r.bytes : null,
    videoKbps: typeof r.videoKbps === 'number' ? r.videoKbps : null,
    passes: typeof r.passes === 'number' ? r.passes : 1,
    sizeOk: r.sizeOk !== false,
    audioVideoDeltaS: typeof r.audioVideoDeltaS === 'number' ? r.audioVideoDeltaS : null,
    warnings: Array.isArray(r.warnings) ? r.warnings.map(String) : [],
    check: r.check ?? null,
    original: err(r.original),
    ...(r.copy ? { copy: err(r.copy) } : {}),
    ...(typeof r.deskItemId === 'string' ? { deskItemId: r.deskItemId } : {}),
    ...(typeof r.removedAt === 'string' ? { removedAt: r.removedAt } : {}),
  };
}
