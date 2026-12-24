import { DEFAULT_FILE_UPLOAD_MAX_SIZE_MB } from '@/app/GlobalConstants';

export const MAX_UPLOAD_FILES = 200;

export type OversizedUploadFile = {
    name: string;
    size: number;
};

export function resolveMaxUploadFileSizeMB(value?: number | null): number {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return value;
    }
    return DEFAULT_FILE_UPLOAD_MAX_SIZE_MB;
}

export function formatMaxUploadFileSizeMB(value?: number | null): number {
    const resolved = resolveMaxUploadFileSizeMB(value);
    return resolved >= 1 ? Number(resolved.toFixed(1)) : Number(resolved.toFixed(2));
}

export function maxUploadFileSizeBytes(maxSizeMB = DEFAULT_FILE_UPLOAD_MAX_SIZE_MB): number {
    return resolveMaxUploadFileSizeMB(maxSizeMB) * 1024 * 1024;
}

export function createFileList(files: File[]): FileList {
    const transfer = new DataTransfer();
    for (const file of files) {
        transfer.items.add(file);
    }
    return transfer.files;
}

export function limitFileList(files: FileList, limit = MAX_UPLOAD_FILES): FileList {
    return createFileList(Array.from(files).slice(0, limit));
}

export interface PartitionedUploadFiles {
    acceptedFiles: File[];
    oversizedFiles: File[];
}

export function partitionFilesBySize(
    files: FileList | File[],
    maxSizeMB = DEFAULT_FILE_UPLOAD_MAX_SIZE_MB,
): PartitionedUploadFiles {
    const maxBytes = maxUploadFileSizeBytes(maxSizeMB);
    const acceptedFiles: File[] = [];
    const oversizedFiles: File[] = [];

    for (const file of Array.from(files)) {
        if (file.size > maxBytes) {
            oversizedFiles.push(file);
        } else {
            acceptedFiles.push(file);
        }
    }

    return { acceptedFiles, oversizedFiles };
}
