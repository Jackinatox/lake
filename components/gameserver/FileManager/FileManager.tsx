'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Input } from '@/components/ui/input';
import { FileWarning, FolderTree } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';

import { DirectoryBreadcrumb } from './components/DirectoryBreadcrumb';
import { FileManagerToolbar } from './components/FileManagerToolbar';
import { DirectoryTable } from './components/DirectoryTable';
import { CreateEntryDialog } from './components/CreateEntryDialog';
import { FileEditorDialog } from './components/FileEditorDialog';
import { FileUploadDialog } from './components/FileUploadDialog';
import { FileDropZone } from './components/FileDropZone';
import type { CreateEntryType, FileEntry, SortColumn, SortDirection } from './types';
import {
    createFolder,
    getDownloadUrl,
    isFileUploadError,
    isUploadAbortedError,
    listDirectory,
    readFile,
    deleteEntry,
    renameEntry,
    type UploadRequest,
    uploadFiles,
    writeFile,
} from './pteroFileApi';
import { GameServer } from '@/models/gameServerModel';
import { FtpAccessDetails } from './components/FtpAccessDetails';
import { FtpPasswordDialog } from './components/FtpPasswordDialog';
import { authClient } from '@/lib/auth-client';
import {
    DEFAULT_FILE_UPLOAD_MAX_SIZE_MB,
    MAX_EDITABLE_FILE_SIZE,
    MAX_EDITABLE_FILE_SIZE_LABEL,
} from '@/app/GlobalConstants';
import { formatFileSize } from '@/lib/Pterodactyl/file-utils';
import { useTranslations } from 'next-intl';
import {
    createFileList,
    formatMaxUploadFileSizeMB,
    MAX_UPLOAD_FILES,
    type OversizedUploadFile,
    partitionFilesBySize,
    resolveMaxUploadFileSizeMB,
} from './uploadLimits';

interface FileManagerProps {
    apiKey: string;
    server: GameServer;
    maxUploadFileSizeMB?: number;
}

type UploadState = {
    open: boolean;
    files: FileList | null;
    oversizedFiles: OversizedUploadFile[];
    omittedCount: number;
    error: string | null;
    uploading: boolean;
    progress: number;
};

type CreateEntryState = {
    open: boolean;
    name: string;
    entryType: CreateEntryType;
    creating: boolean;
};

type FileEditorState = {
    isOpen: boolean;
    path: string | null;
    fileName: string | null;
    content: string;
    loading: boolean;
    saving: boolean;
    isBinary: boolean;
};

const initialEditorState: FileEditorState = {
    isOpen: false,
    path: null,
    fileName: null,
    content: '',
    loading: false,
    saving: false,
    isBinary: false,
};

const initialUploadState: UploadState = {
    open: false,
    files: null,
    oversizedFiles: [],
    omittedCount: 0,
    error: null,
    uploading: false,
    progress: 0,
};

const initialCreateEntryState: CreateEntryState = {
    open: false,
    name: '',
    entryType: 'file',
    creating: false,
};

const textLikeMimePrefixes = [
    'text/',
    'application/json',
    'application/xml',
    'application/yaml',
    'application/x-yaml',
    'application/javascript',
    'application/x-sh',
];

const textLikeExtensions = [
    '.txt',
    '.log',
    '.conf',
    '.config',
    '.cfg',
    '.ini',
    '.properties',
    '.json',
    '.xml',
    '.yaml',
    '.yml',
    '.toml',
    '.js',
    '.ts',
    '.jsx',
    '.tsx',
    '.css',
    '.scss',
    '.sass',
    '.html',
    '.htm',
    '.md',
    '.markdown',
    '.sh',
    '.bash',
    '.bat',
    '.cmd',
    '.py',
    '.java',
    '.cpp',
    '.c',
    '.h',
    '.hpp',
    '.php',
    '.rb',
    '.go',
    '.rs',
    '.swift',
    '.sql',
    '.env',
];

function isTextLikeFile(entry: FileEntry) {
    if (!entry.isFile) return false;
    if (textLikeMimePrefixes.some((prefix) => entry.mimetype?.startsWith(prefix))) {
        return true;
    }

    const lastDot = entry.name.lastIndexOf('.');
    if (lastDot === -1) return false;
    const extension = entry.name.slice(lastDot).toLowerCase();
    return textLikeExtensions.includes(extension);
}

function buildChildPath(parent: string, name: string, isDirectory: boolean) {
    if (!parent || parent === '/') {
        return `/${name}${isDirectory ? '/' : ''}`;
    }
    return `${parent}${name}${isDirectory ? '/' : ''}`;
}

function getParentPath(path: string) {
    if (!path || path === '/') return '/';
    const segments = path.split('/').filter(Boolean);
    segments.pop();
    return segments.length ? `/${segments.join('/')}/` : '/';
}

function normalizeDirectoryPath(path: string) {
    if (!path) return '/';
    if (path === '/') return '/';
    return path.endsWith('/') ? path : `${path}/`;
}

function validateEntryName(name: string) {
    if (!name) {
        return 'required';
    }

    if (name === '.' || name === '..' || name.includes('/')) {
        return 'invalid';
    }

    return null;
}

const parseTimestamp = (value: string | undefined) => {
    if (!value) return 0;
    const timestamp = Date.parse(value);
    return Number.isNaN(timestamp) ? 0 : timestamp;
};

const sorters: Record<SortColumn, (a: FileEntry, b: FileEntry) => number> = {
    name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    size: (a, b) => (a.size ?? 0) - (b.size ?? 0),
    modifiedAt: (a, b) => parseTimestamp(a.modifiedAt) - parseTimestamp(b.modifiedAt),
    createdAt: (a, b) => parseTimestamp(a.createdAt) - parseTimestamp(b.createdAt),
};

const FileManager = ({
    server,
    apiKey,
    maxUploadFileSizeMB = DEFAULT_FILE_UPLOAD_MAX_SIZE_MB,
}: FileManagerProps) => {
    const { toast } = useToast();
    const effectiveMaxUploadFileSizeMB = resolveMaxUploadFileSizeMB(maxUploadFileSizeMB);
    const displayMaxUploadFileSizeMB = formatMaxUploadFileSizeMB(maxUploadFileSizeMB);
    const [currentPath, setCurrentPath] = useState<string>('/');
    const [entries, setEntries] = useState<FileEntry[]>([]);
    const [loading, setLoading] = useState<boolean>(false);
    const [error, setError] = useState<string | null>(null);
    const [sortColumn, setSortColumn] = useState<SortColumn>('name');
    const [sortDirection, setSortDirection] = useState<SortDirection>('asc');
    const [filter, setFilter] = useState<string>('');
    const [editorState, setEditorState] = useState<FileEditorState>(initialEditorState);
    const [uploadState, setUploadState] = useState<UploadState>(initialUploadState);
    const [createEntryState, setCreateEntryState] =
        useState<CreateEntryState>(initialCreateEntryState);
    const [isFtpDetailsOpen, setIsFtpDetailsOpen] = useState<boolean>(false);
    const [passwordDialogOpen, setPasswordDialogOpen] = useState(false);
    const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
    const [renameValue, setRenameValue] = useState('');
    const [renaming, setRenaming] = useState<boolean>(false);
    const [deleteTarget, setDeleteTarget] = useState<FileEntry | null>(null);
    const [deleting, setDeleting] = useState<boolean>(false);
    const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
    const activeUploadRef = useRef<UploadRequest | null>(null);
    const { data: session } = authClient.useSession();
    const t = useTranslations('gameserver.fileManager');

    const canInteract = Boolean(server && apiKey);

    const fetchDirectory = useCallback(
        async (path: string) => {
            if (!canInteract) return;

            const normalized = normalizeDirectoryPath(path);
            setLoading(true);
            setError(null);
            try {
                const response = await listDirectory(server.identifier, normalized, apiKey);
                setEntries(response.data ?? []);
                setCurrentPath(normalized);
                setOpenMenuKey(null);
            } catch (err) {
                console.error('Failed to load directory', err);
                const message = err instanceof Error ? err.message : 'Failed to load directory';
                setError(message);
                toast({
                    title: t('toasts.unableToList'),
                    description: message,
                    variant: 'destructive',
                });
            } finally {
                setLoading(false);
            }
        },
        [apiKey, canInteract, server.identifier, t, toast],
    );

    useEffect(() => {
        void fetchDirectory('/');
    }, [fetchDirectory]);

    const sortedEntries = useMemo(() => {
        const filtered = filter
            ? entries.filter((entry) => entry.name.toLowerCase().includes(filter.toLowerCase()))
            : entries;

        const sorted = [...filtered].sort((a, b) => {
            if (a.isFile !== b.isFile) {
                return a.isFile ? 1 : -1;
            }
            const comparator = sorters[sortColumn] ?? sorters.name;
            const directionFactor = sortDirection === 'asc' ? 1 : -1;
            return comparator(a, b) * directionFactor;
        });

        return sorted;
    }, [entries, filter, sortColumn, sortDirection]);

    const handleSort = (column: SortColumn) => {
        setSortColumn((prevColumn) => {
            if (prevColumn === column) {
                setSortDirection((prevDirection) => (prevDirection === 'asc' ? 'desc' : 'asc'));
                return prevColumn;
            }
            setSortDirection('asc');
            return column;
        });
    };

    const handleNavigateTo = (path: string) => {
        if (!canInteract) return;
        void fetchDirectory(path);
    };

    const handleNavigateUp = () => {
        if (!canInteract) return;
        const parent = getParentPath(currentPath);
        void fetchDirectory(parent);
    };

    const openFile = async (entry: FileEntry) => {
        const filePath = buildChildPath(currentPath, entry.name, false);

        setEditorState({
            ...initialEditorState,
            isOpen: true,
            path: filePath,
            fileName: entry.name,
            loading: true,
            isBinary: false,
        });

        try {
            const content = await readFile(server.identifier, filePath, apiKey);
            setEditorState((state) => ({
                ...state,
                content,
                loading: false,
            }));
        } catch (err) {
            const message =
                err instanceof Error ? err.message : t('toasts.unableToOpenDescription');
            toast({
                title: t('toasts.unableToOpen'),
                description: message,
                variant: 'destructive',
            });
            setEditorState(initialEditorState);
        }
    };

    const handleEntryOpen = (entry: FileEntry) => {
        if (!canInteract) return;
        if (entry.isFile) {
            const entryKey = `${currentPath}${entry.name}`;
            if (!isTextLikeFile(entry)) {
                return;
            }
            if ((entry.size ?? 0) > MAX_EDITABLE_FILE_SIZE) {
                toast({
                    title: t('toasts.fileTooLarge'),
                    description: t('toasts.fileTooLargeDescription', {
                        maxSize: MAX_EDITABLE_FILE_SIZE_LABEL,
                    }),
                });
                return;
            }
            setOpenMenuKey(null);
            void openFile(entry);
        } else {
            setOpenMenuKey(null);
            const directoryPath = buildChildPath(currentPath, entry.name, true);
            void fetchDirectory(directoryPath);
        }
    };

    const handleEditorClose = () => {
        setEditorState(initialEditorState);
    };

    const handleSaveFile = async () => {
        if (!editorState.path) return;

        setEditorState((state) => ({ ...state, saving: true }));

        try {
            await writeFile(server.identifier, editorState.path, editorState.content, apiKey);
            toast({
                title: t('toasts.fileSaved'),
                description: t('toasts.fileSavedDescription', {
                    fileName: editorState.fileName ?? '',
                }),
            });
            handleEditorClose();
            await fetchDirectory(currentPath);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to save file';
            toast({
                title: t('toasts.unableToSave'),
                description: message,
                variant: 'destructive',
            });
        } finally {
            setEditorState((state) => ({ ...state, saving: false }));
        }
    };

    const handleDownload = async (entry: FileEntry) => {
        if (!canInteract) return;
        if (!entry.isFile) return;

        const filePath = buildChildPath(currentPath, entry.name, false);
        setOpenMenuKey(null);

        try {
            const url = await getDownloadUrl(server.identifier, filePath, apiKey);
            window.open(url, '_blank', 'noopener,noreferrer');
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to start download';
            toast({
                title: t('toasts.unableToDownload'),
                description: message,
                variant: 'destructive',
            });
        }
    };

    const handleRenameRequest = (entry: FileEntry) => {
        if (!canInteract) return;
        setRenameTarget(entry);
        setRenameValue(entry.name);
        setOpenMenuKey(null);
    };

    const handleRenameConfirm = async () => {
        if (!canInteract || !renameTarget) return;
        const trimmed = renameValue.trim();
        if (!trimmed) {
            toast({
                title: t('toasts.nameRequired'),
                description: t('toasts.nameRequiredDescription'),
                variant: 'destructive',
            });
            return;
        }

        if (trimmed === renameTarget.name) {
            setRenameTarget(null);
            setRenameValue('');
            return;
        }

        setRenaming(true);
        try {
            await renameEntry(server.identifier, currentPath, renameTarget.name, trimmed, apiKey);
            toast({
                title: t('toasts.entryRenamed'),
                description: t('toasts.entryRenamedDescription', {
                    oldName: renameTarget.name,
                    newName: trimmed,
                }),
            });
            setRenameTarget(null);
            setRenameValue('');
            await fetchDirectory(currentPath);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to rename entry';
            toast({
                title: t('toasts.unableToRename'),
                description: message,
                variant: 'destructive',
            });
        } finally {
            setRenaming(false);
        }
    };

    const handleDeleteRequest = (entry: FileEntry) => {
        if (!canInteract) return;
        setDeleteTarget(entry);
        setOpenMenuKey(null);
    };

    const handleDeleteConfirm = async () => {
        if (!canInteract || !deleteTarget) return;
        setDeleting(true);
        try {
            await deleteEntry(server.identifier, currentPath, deleteTarget.name, apiKey);
            toast({
                title: t('toasts.entryDeleted'),
                description: t('toasts.entryDeletedDescription', { name: deleteTarget.name }),
            });
            setDeleteTarget(null);
            setOpenMenuKey(null);
            if (deleteTarget.isFile && editorState.fileName === deleteTarget.name) {
                setEditorState(initialEditorState);
            }
            await fetchDirectory(currentPath);
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Failed to delete entry';
            toast({
                title: t('toasts.unableToDelete'),
                description: message,
                variant: 'destructive',
            });
        } finally {
            setDeleting(false);
        }
    };

    const handleRenameDialogClose = () => {
        if (renaming) return;
        setRenameTarget(null);
        setRenameValue('');
    };

    const handleDeleteDialogClose = () => {
        if (deleting) return;
        setDeleteTarget(null);
    };

    const handleUploadDialogOpen = (open: boolean) => {
        if (open) {
            setUploadState((state) => ({ ...state, open: true }));
        } else {
            if (uploadState.uploading) {
                activeUploadRef.current?.abort();
                return;
            }
            setUploadState(initialUploadState);
        }
    };

    const notifyOversizedFiles = (oversizedFiles: OversizedUploadFile[]) => {
        if (oversizedFiles.length === 0) return;

        if (oversizedFiles.length === 1) {
            const [file] = oversizedFiles;
            toast({
                title: t('toasts.uploadFileTooLarge'),
                description: t('toasts.uploadFileTooLargeSingleDescription', {
                    fileName: file.name,
                    fileSize: formatFileSize(file.size),
                    maxSize: displayMaxUploadFileSizeMB,
                }),
                variant: 'destructive',
            });
            return;
        }

        toast({
            title: t('toasts.uploadFilesTooLarge'),
            description: t('toasts.uploadFileTooLargeMultipleDescription', {
                count: oversizedFiles.length,
                maxSize: displayMaxUploadFileSizeMB,
            }),
            variant: 'destructive',
        });
    };

    const getUploadErrorMessage = (err: unknown): string => {
        if (isFileUploadError(err)) {
            switch (err.code) {
                case 'FILE_TOO_LARGE':
                    return t('toasts.uploadServerFileTooLargeDescription', {
                        maxSize: displayMaxUploadFileSizeMB,
                    });
                case 'BAD_REQUEST':
                    return (
                        err.serverMessage ||
                        t('toasts.uploadBadRequestDescription', {
                            maxSize: displayMaxUploadFileSizeMB,
                        })
                    );
                case 'NETWORK_ERROR':
                    return t('toasts.uploadNetworkErrorDescription', {
                        maxSize: displayMaxUploadFileSizeMB,
                    });
                case 'HTTP_ERROR':
                    return (
                        err.serverMessage ||
                        t('toasts.uploadFailedWithStatus', { status: err.status })
                    );
            }
        }

        return err instanceof Error && err.message ? err.message : t('toasts.uploadFailed');
    };

    const normalizeUploadSelection = (files: FileList) => {
        const { acceptedFiles, oversizedFiles } = partitionFilesBySize(
            files,
            effectiveMaxUploadFileSizeMB,
        );
        const oversizedSummaries: OversizedUploadFile[] = oversizedFiles.map((file) => ({
            name: file.name,
            size: file.size,
        }));

        if (acceptedFiles.length === 0) {
            return {
                files: null,
                oversizedFiles: oversizedSummaries,
                omittedCount: 0,
            };
        }

        if (acceptedFiles.length > MAX_UPLOAD_FILES) {
            const omittedCount = acceptedFiles.length - MAX_UPLOAD_FILES;
            toast({
                title: t('toasts.uploadSelectionLimited'),
                description: t('toasts.uploadSelectionLimitedDescription', {
                    maxFiles: MAX_UPLOAD_FILES,
                    omittedCount,
                }),
            });

            return {
                files: createFileList(acceptedFiles.slice(0, MAX_UPLOAD_FILES)),
                oversizedFiles: oversizedSummaries,
                omittedCount,
            };
        }

        return {
            files: createFileList(acceptedFiles),
            oversizedFiles: oversizedSummaries,
            omittedCount: 0,
        };
    };

    const handleFileSelect = (files: FileList | null) => {
        if (!files || files.length === 0) {
            setUploadState((state) => ({
                ...state,
                files: null,
                oversizedFiles: [],
                omittedCount: 0,
                error: null,
            }));
            return;
        }

        const { files: validFiles, oversizedFiles, omittedCount } = normalizeUploadSelection(files);
        setUploadState((state) => ({
            ...state,
            files: validFiles,
            oversizedFiles,
            omittedCount,
            error: null,
        }));
    };

    const handleFilesDrop = (files: FileList) => {
        if (!canInteract || uploadState.uploading) return;

        const { files: validFiles, oversizedFiles, omittedCount } = normalizeUploadSelection(files);

        if (!validFiles) {
            if (oversizedFiles.length > 0) {
                notifyOversizedFiles(oversizedFiles);
                setIsFtpDetailsOpen(true);
            }
            return;
        }

        setUploadState({
            open: true,
            files: validFiles,
            oversizedFiles,
            omittedCount,
            error: null,
            uploading: false,
            progress: 0,
        });
    };

    const handleFolderDrop = () => {
        setIsFtpDetailsOpen(true);
        toast({
            title: t('toasts.folderDropRejected'),
            description: t('toasts.folderDropRejectedDescription'),
            variant: 'destructive',
        });
    };

    const handleAbortUpload = () => {
        activeUploadRef.current?.abort();
    };

    const handleUpload = async () => {
        if (!canInteract) return;
        if (!uploadState.files || uploadState.files.length === 0) {
            toast({
                title: t('toasts.noFilesSelected'),
                description: t('toasts.noFilesSelectedDescription'),
            });
            return;
        }

        const { acceptedFiles, oversizedFiles } = partitionFilesBySize(
            uploadState.files,
            effectiveMaxUploadFileSizeMB,
        );
        if (oversizedFiles.length > 0) {
            const oversizedSummaries: OversizedUploadFile[] = oversizedFiles.map((file) => ({
                name: file.name,
                size: file.size,
            }));
            notifyOversizedFiles(oversizedSummaries);
            setUploadState((state) => ({
                ...state,
                files: acceptedFiles.length > 0 ? createFileList(acceptedFiles) : null,
                oversizedFiles: oversizedSummaries,
                error: null,
            }));
            return;
        }

        setUploadState((state) => ({ ...state, uploading: true, progress: 0, error: null }));

        const request = uploadFiles(
            server.identifier,
            currentPath,
            uploadState.files,
            apiKey,
            (progress) => {
                setUploadState((state) => ({ ...state, progress }));
            },
        );
        activeUploadRef.current = request;

        try {
            await request.promise;

            toast({
                title: t('toasts.uploadComplete'),
                description: t('toasts.uploadCompleteDescription', {
                    count: uploadState.files.length,
                }),
            });

            setUploadState(initialUploadState);
            await fetchDirectory(currentPath);
        } catch (err) {
            if (isUploadAbortedError(err)) {
                toast({
                    title: t('toasts.uploadCancelled'),
                    description: t('toasts.uploadCancelledDescription'),
                });
                setUploadState((state) => ({
                    ...state,
                    uploading: false,
                    progress: 0,
                    error: null,
                }));
                return;
            }

            const message = getUploadErrorMessage(err);
            toast({
                title: t('toasts.unableToUpload'),
                description: message,
                variant: 'destructive',
            });
            setUploadState((state) => ({
                ...state,
                uploading: false,
                progress: 0,
                error: message,
            }));
        } finally {
            if (activeUploadRef.current === request) {
                activeUploadRef.current = null;
            }
        }
    };

    const handleCreateDialogOpen = (open: boolean) => {
        if (open) {
            setCreateEntryState((state) => ({ ...state, open: true }));
            return;
        }

        if (createEntryState.creating) {
            return;
        }

        setCreateEntryState(initialCreateEntryState);
    };

    const handleCreateRequest = (entryType: CreateEntryType) => {
        if (!canInteract) return;
        setCreateEntryState({
            open: true,
            name: '',
            entryType,
            creating: false,
        });
    };

    const handleCreateConfirm = async () => {
        if (!canInteract) return;

        const trimmed = createEntryState.name.trim();
        const validationError = validateEntryName(trimmed);
        if (validationError === 'required') {
            toast({
                title: t('toasts.createNameRequired'),
                description: t('toasts.createNameRequiredDescription'),
                variant: 'destructive',
            });
            return;
        }

        if (validationError === 'invalid') {
            toast({
                title: t('toasts.invalidEntryName'),
                description: t('toasts.invalidEntryNameDescription'),
                variant: 'destructive',
            });
            return;
        }

        if (entries.some((entry) => entry.name === trimmed)) {
            toast({
                title: t('toasts.entryAlreadyExists'),
                description: t('toasts.entryAlreadyExistsDescription', { name: trimmed }),
                variant: 'destructive',
            });
            return;
        }

        setCreateEntryState((state) => ({ ...state, creating: true }));

        try {
            if (createEntryState.entryType === 'folder') {
                await createFolder(server.identifier, currentPath, trimmed, apiKey);
                toast({
                    title: t('toasts.folderCreated'),
                    description: t('toasts.folderCreatedDescription', { name: trimmed }),
                });
            } else {
                await writeFile(
                    server.identifier,
                    buildChildPath(currentPath, trimmed, false),
                    '',
                    apiKey,
                );
                toast({
                    title: t('toasts.fileCreated'),
                    description: t('toasts.fileCreatedDescription', { name: trimmed }),
                });
            }

            setCreateEntryState(initialCreateEntryState);
            await fetchDirectory(currentPath);
        } catch (err) {
            const message =
                err instanceof Error
                    ? err.message
                    : createEntryState.entryType === 'folder'
                      ? t('toasts.unableToCreateFolder')
                      : t('toasts.unableToCreateFile');

            toast({
                title:
                    createEntryState.entryType === 'folder'
                        ? t('toasts.unableToCreateFolder')
                        : t('toasts.unableToCreateFile'),
                description: message,
                variant: 'destructive',
            });
        } finally {
            setCreateEntryState((state) => ({ ...state, creating: false }));
        }
    };

    const handleChangePassword = () => {
        setPasswordDialogOpen(true);
    };

    return (
        <Card className="border-0 shadow-sm h-full min-h-72 w-full min-w-0">
            <CardHeader className="space-y-2 p-3 pb-0">
                <CardTitle className="flex items-center gap-2 text-base">
                    <FolderTree className="h-5 w-5" />
                    {t('title')}
                </CardTitle>
                {!canInteract && (
                    <Alert variant="destructive">
                        <AlertDescription className="flex items-center gap-2 text-sm">
                            <FileWarning className="h-4 w-4" />
                            {t('noApiKeyAlert')}
                        </AlertDescription>
                    </Alert>
                )}
            </CardHeader>
            <CardContent className="space-y-3 p-3 pt-3">
                <FtpAccessDetails
                    isOpen={isFtpDetailsOpen}
                    onOpenChange={setIsFtpDetailsOpen}
                    host={'sftp://' + server.sftp_details.ip}
                    port={server.sftp_details.port.toString()}
                    username={session?.user.ptUsername + '.' + server.identifier}
                    onChangePassword={handleChangePassword}
                />

                <FileManagerToolbar
                    onRefresh={() => fetchDirectory(currentPath)}
                    onCreateFileClick={() => handleCreateRequest('file')}
                    onCreateFolderClick={() => handleCreateRequest('folder')}
                    onUploadClick={() => handleUploadDialogOpen(true)}
                    onFilterChange={setFilter}
                    disabled={!canInteract || loading}
                    loading={loading}
                />

                <DirectoryBreadcrumb path={currentPath} onNavigate={handleNavigateTo} />

                {error && (
                    <Alert variant="destructive">
                        <AlertDescription>{error}</AlertDescription>
                    </Alert>
                )}

                <FileDropZone
                    disabled={!canInteract || loading || uploadState.uploading}
                    maxUploadFileSizeMB={effectiveMaxUploadFileSizeMB}
                    onFilesDrop={handleFilesDrop}
                    onFolderDrop={handleFolderDrop}
                >
                    <DirectoryTable
                        entries={sortedEntries}
                        currentPath={currentPath}
                        loading={loading}
                        sortColumn={sortColumn}
                        sortDirection={sortDirection}
                        onSort={handleSort}
                        onOpen={handleEntryOpen}
                        onDownload={handleDownload}
                        onRename={handleRenameRequest}
                        onDelete={handleDeleteRequest}
                        onNavigateUp={handleNavigateUp}
                        menuOpenKey={openMenuKey}
                        onMenuOpenKeyChange={setOpenMenuKey}
                        isTextLikeFile={isTextLikeFile}
                    />
                </FileDropZone>
            </CardContent>

            <FileEditorDialog
                open={editorState.isOpen}
                fileName={editorState.fileName}
                filePath={editorState.path}
                isBinary={editorState.isBinary}
                loading={editorState.loading}
                saving={editorState.saving}
                content={editorState.content}
                onChange={(value) => setEditorState((state) => ({ ...state, content: value }))}
                onSave={handleSaveFile}
                onClose={handleEditorClose}
            />

            <CreateEntryDialog
                open={createEntryState.open}
                directory={currentPath}
                entryType={createEntryState.entryType}
                name={createEntryState.name}
                isCreating={createEntryState.creating}
                onOpenChange={handleCreateDialogOpen}
                onNameChange={(name) => setCreateEntryState((state) => ({ ...state, name }))}
                onCreate={handleCreateConfirm}
            />

            <FileUploadDialog
                open={uploadState.open}
                directory={currentPath}
                progress={uploadState.progress}
                isUploading={uploadState.uploading}
                files={uploadState.files}
                maxUploadFileSizeMB={effectiveMaxUploadFileSizeMB}
                oversizedFiles={uploadState.oversizedFiles}
                omittedCount={uploadState.omittedCount}
                uploadError={uploadState.error}
                onOpenChange={handleUploadDialogOpen}
                onFileSelect={handleFileSelect}
                onAbort={handleAbortUpload}
                onUpload={handleUpload}
            />

            <FtpPasswordDialog
                open={passwordDialogOpen}
                onOpenChange={setPasswordDialogOpen}
                serverIdentifier={server.identifier}
            />

            <AlertDialog
                open={Boolean(renameTarget)}
                onOpenChange={(open) => (!open ? handleRenameDialogClose() : null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {renameTarget?.isFile
                                ? t('rename.dialogTitleFile')
                                : t('rename.dialogTitleFolder')}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            {t('rename.dialogDescription', { name: '' })}{' '}
                            <span className="font-semibold">{renameTarget?.name}</span>.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <Input
                        value={renameValue}
                        onChange={(event) => setRenameValue(event.target.value)}
                        placeholder={t('rename.inputPlaceholder')}
                        autoFocus
                        disabled={renaming}
                    />
                    <AlertDialogFooter>
                        <AlertDialogCancel onClick={handleRenameDialogClose} disabled={renaming}>
                            {t('rename.cancelButton')}
                        </AlertDialogCancel>
                        <AlertDialogAction onClick={handleRenameConfirm} disabled={renaming}>
                            {renaming ? t('rename.renamingButton') : t('rename.renameButton')}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            <AlertDialog
                open={Boolean(deleteTarget)}
                onOpenChange={(open) => (!open ? handleDeleteDialogClose() : null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>
                            {deleteTarget?.isFile
                                ? t('delete.dialogTitleFile')
                                : t('delete.dialogTitleFolder')}
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            {t('delete.dialogDescription', { name: '' })}
                            <span className="font-semibold"> {deleteTarget?.name}</span>.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel onClick={handleDeleteDialogClose} disabled={deleting}>
                            {t('delete.cancelButton')}
                        </AlertDialogCancel>
                        <AlertDialogAction
                            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                            onClick={handleDeleteConfirm}
                            disabled={deleting}
                        >
                            {deleting ? t('delete.deletingButton') : t('delete.deleteButton')}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </Card>
    );
};

export default FileManager;
