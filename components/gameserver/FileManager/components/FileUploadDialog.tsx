'use client';

import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from '@/components/ui/dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { AlertCircle, UploadCloud } from 'lucide-react';
import { formatFileSize } from '@/lib/Pterodactyl/file-utils';
import { ChangeEvent, ReactNode, memo, useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { DEFAULT_FILE_UPLOAD_MAX_SIZE_MB } from '@/app/GlobalConstants';
import {
    createFileList,
    MAX_UPLOAD_FILES,
    type OversizedUploadFile,
    partitionFilesBySize,
    resolveMaxUploadFileSizeMB,
} from '../uploadLimits';

interface FileUploadDialogProps {
    children?: ReactNode;
    open: boolean;
    directory: string;
    progress: number;
    isUploading: boolean;
    files: FileList | null;
    maxUploadFileSizeMB?: number;
    oversizedFiles?: OversizedUploadFile[];
    uploadError?: string | null;
    onOpenChange: (open: boolean) => void;
    onFileSelect: (files: FileList | null, oversizedFiles?: OversizedUploadFile[]) => void;
    onAbort: () => void;
    onUpload: () => void;
}

function formatDirectory(directory: string) {
    return directory || '/';
}

function getTotalBytes(files: FileList | null): number {
    if (!files || files.length === 0) return 0;
    return Array.from(files).reduce((sum, file) => sum + (file.size ?? 0), 0);
}

const FileUploadDialogComponent = ({
    children,
    open,
    directory,
    progress,
    isUploading,
    files,
    maxUploadFileSizeMB = DEFAULT_FILE_UPLOAD_MAX_SIZE_MB,
    oversizedFiles,
    uploadError,
    onOpenChange,
    onFileSelect,
    onAbort,
    onUpload,
}: FileUploadDialogProps) => {
    const t = useTranslations('gameserver.fileManager.upload');
    const effectiveMaxUploadFileSizeMB = resolveMaxUploadFileSizeMB(maxUploadFileSizeMB);
    const [omittedCount, setOmittedCount] = useState(0);
    const [localOversizedFiles, setLocalOversizedFiles] = useState<OversizedUploadFile[]>([]);
    const displayedOversizedFiles = oversizedFiles ?? localOversizedFiles;

    const progressLabel = useMemo(() => {
        if (!isUploading) return null;
        return `${progress}%`;
    }, [isUploading, progress]);

    const totalBytes = useMemo(() => getTotalBytes(files), [files]);

    const handleDialogOpenChange = (nextOpen: boolean) => {
        if (!nextOpen && !isUploading) {
            setOmittedCount(0);
            setLocalOversizedFiles([]);
        }
        onOpenChange(nextOpen);
    };

    const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
        const selected = event.target.files;
        if (!selected || selected.length === 0) {
            setOmittedCount(0);
            setLocalOversizedFiles([]);
            onFileSelect(null, []);
            return;
        }

        const { acceptedFiles, oversizedFiles: rejected } = partitionFilesBySize(
            selected,
            effectiveMaxUploadFileSizeMB,
        );
        const rejectedSummaries: OversizedUploadFile[] = rejected.map((file) => ({
            name: file.name,
            size: file.size,
        }));
        setLocalOversizedFiles(rejectedSummaries);

        if (acceptedFiles.length === 0) {
            setOmittedCount(0);
            onFileSelect(null, rejectedSummaries);
            event.target.value = '';
            return;
        }

        if (acceptedFiles.length > MAX_UPLOAD_FILES) {
            setOmittedCount(acceptedFiles.length - MAX_UPLOAD_FILES);
            onFileSelect(
                createFileList(acceptedFiles.slice(0, MAX_UPLOAD_FILES)),
                rejectedSummaries,
            );
        } else {
            setOmittedCount(0);
            onFileSelect(createFileList(acceptedFiles), rejectedSummaries);
        }
        event.target.value = '';
    };

    return (
        <Dialog open={open} onOpenChange={handleDialogOpenChange}>
            {children && <DialogTrigger asChild>{children}</DialogTrigger>}
            <DialogContent className="flex max-h-[85vh] flex-col overflow-hidden">
                <DialogHeader className="shrink-0">
                    <DialogTitle>{t('dialogTitle')}</DialogTitle>
                    <DialogDescription>
                        {t('dialogDescription', { directory: formatDirectory(directory) })}
                    </DialogDescription>
                </DialogHeader>

                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto">
                    <div className="rounded-lg border border-dashed p-6 text-center">
                        <UploadCloud className="mx-auto h-10 w-10 text-muted-foreground" />
                        <p className="mt-4 text-sm text-muted-foreground">{t('selectFilesText')}</p>
                        <div className="mt-4 flex justify-center">
                            <Label
                                htmlFor="file-upload-input"
                                className="cursor-pointer rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm hover:bg-primary/90"
                            >
                                {t('chooseFilesButton')}
                            </Label>
                            <Input
                                id="file-upload-input"
                                type="file"
                                multiple
                                className="sr-only"
                                onChange={handleFileChange}
                                disabled={isUploading}
                            />
                        </div>
                        <p className="mt-4 text-xs font-medium text-muted-foreground">
                            {t('maxFileSizeInfo', { maxSize: effectiveMaxUploadFileSizeMB })}
                        </p>
                        <p className="mt-1 text-xs text-muted-foreground">{t('sftpHint')}</p>
                    </div>

                    {displayedOversizedFiles.length > 0 && (
                        <Alert variant="destructive">
                            <AlertCircle className="h-4 w-4" />
                            <AlertTitle>
                                {displayedOversizedFiles.length === 1
                                    ? t('fileTooLargeTitle')
                                    : t('filesTooLargeTitle')}
                            </AlertTitle>
                            <AlertDescription className="space-y-2">
                                <p>
                                    {displayedOversizedFiles.length === 1
                                        ? t('fileTooLargeSingleDescription', {
                                              fileName: displayedOversizedFiles[0].name,
                                              fileSize: formatFileSize(
                                                  displayedOversizedFiles[0].size,
                                              ),
                                              maxSize: effectiveMaxUploadFileSizeMB,
                                          })
                                        : t('fileTooLargeMultipleDescription', {
                                              count: displayedOversizedFiles.length,
                                              maxSize: effectiveMaxUploadFileSizeMB,
                                          })}
                                </p>
                                {displayedOversizedFiles.length > 1 && (
                                    <ul className="max-h-24 space-y-1 overflow-y-auto rounded bg-destructive/10 p-2 text-xs">
                                        {displayedOversizedFiles.map((file, index) => (
                                            <li
                                                key={`${file.name}-${file.size}-${index}`}
                                                className="flex items-center gap-2"
                                            >
                                                <span className="min-w-0 flex-1 truncate font-mono">
                                                    {file.name}
                                                </span>
                                                <span className="shrink-0 tabular-nums">
                                                    {formatFileSize(file.size)}
                                                </span>
                                            </li>
                                        ))}
                                    </ul>
                                )}
                                <p className="text-xs">{t('sftpHint')}</p>
                            </AlertDescription>
                        </Alert>
                    )}

                    {uploadError && (
                        <Alert variant="destructive">
                            <AlertCircle className="h-4 w-4" />
                            <AlertDescription>{uploadError}</AlertDescription>
                        </Alert>
                    )}

                    {files && files.length > 0 && (
                        <div className="rounded-md border bg-muted/40 p-3 text-sm overflow-hidden">
                            <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                                <p className="font-medium">
                                    {t('selectedFilesLabel')}{' '}
                                    <span className="text-muted-foreground">
                                        ({files.length}/{MAX_UPLOAD_FILES})
                                    </span>
                                </p>
                                <p className="text-xs text-muted-foreground">
                                    {t('totalLabel', { size: formatFileSize(totalBytes) })}
                                </p>
                            </div>

                            {omittedCount > 0 && (
                                <p className="mt-2 text-xs text-destructive">
                                    {t('selectionLimitedMessage', {
                                        maxFiles: MAX_UPLOAD_FILES,
                                        omittedCount,
                                    })}
                                </p>
                            )}

                            <div className="mt-2 max-h-56 overflow-y-auto rounded-md bg-background/60 p-2">
                                <ul className="space-y-1 text-xs">
                                    {Array.from(files).map((file) => (
                                        <li
                                            key={`${file.name}-${file.size}-${file.lastModified}`}
                                            className="flex items-center gap-2"
                                        >
                                            <span className="min-w-0 flex-1 truncate font-mono">
                                                {file.name}
                                            </span>
                                            <span className="shrink-0 tabular-nums text-muted-foreground">
                                                {formatFileSize(file.size)}
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        </div>
                    )}

                    {isUploading && (
                        <div className="space-y-2">
                            <Progress value={progress} />
                            <p className="text-sm text-muted-foreground">{progressLabel}</p>
                        </div>
                    )}
                </div>

                <DialogFooter className="shrink-0 gap-2">
                    <Button
                        type="button"
                        variant="outline"
                        onClick={() => (isUploading ? onAbort() : handleDialogOpenChange(false))}
                    >
                        {isUploading ? t('abortButton') : t('cancelButton')}
                    </Button>
                    <Button
                        type="button"
                        onClick={onUpload}
                        disabled={isUploading || !files || files.length === 0}
                    >
                        {isUploading ? t('uploadingButton') : t('uploadButton')}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

export const FileUploadDialog = memo(FileUploadDialogComponent);
