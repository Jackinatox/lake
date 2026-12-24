export type PteroFileEntry = {
    name: string;
    mode: string;
    modeBits: string;
    size: number;
    isFile: boolean;
    isSymlink: boolean;
    mimetype: string;
    createdAt: string;
    modifiedAt: string;
};

export type DirectoryListingResponse = {
    data: PteroFileEntry[];
};

export class UploadAbortedError extends Error {
    constructor() {
        super('Upload aborted');
        this.name = 'UploadAbortedError';
    }
}

export type UploadErrorCode = 'FILE_TOO_LARGE' | 'BAD_REQUEST' | 'HTTP_ERROR' | 'NETWORK_ERROR';

export class FileUploadError extends Error {
    readonly code: UploadErrorCode;
    readonly status: number;
    readonly serverMessage?: string;

    constructor(
        message: string,
        options: {
            code: UploadErrorCode;
            status: number;
            serverMessage?: string;
        },
    ) {
        super(message);
        this.name = 'FileUploadError';
        this.code = options.code;
        this.status = options.status;
        this.serverMessage = options.serverMessage;
    }
}

/** Thrown by `readFile` when the file does not exist (HTTP 404). */
export class FileNotFoundError extends Error {
    constructor(filePath: string) {
        super(`File not found: ${filePath}`);
        this.name = 'FileNotFoundError';
    }
}

export type UploadRequest = {
    promise: Promise<void>;
    abort: () => void;
};

function assertConfig(apiKey: string | undefined) {
    const PANEL_URL = process.env.NEXT_PUBLIC_PTERODACTYL_URL;
    if (!PANEL_URL) {
        throw new Error('NEXT_PUBLIC_PTERODACTYL_URL environment variable is not set');
    }

    if (!apiKey) {
        throw new Error('Pterodactyl API key is required');
    }
}

function buildHeaders(apiKey: string) {
    return {
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
    } satisfies HeadersInit;
}

function ensureLeadingSlash(path: string) {
    if (!path.startsWith('/')) {
        return `/${path}`;
    }
    return path;
}

export async function listDirectory(
    serverId: string,
    directory: string,
    apiKey: string,
): Promise<DirectoryListingResponse> {
    const PANEL_URL = process.env.NEXT_PUBLIC_PTERODACTYL_URL;
    assertConfig(apiKey);
    const safeDirectory = encodeURIComponent(directory || '/');
    const response = await fetch(
        `${PANEL_URL}/api/client/servers/${serverId}/files/list?directory=${safeDirectory}`,
        {
            headers: buildHeaders(apiKey),
        },
    );

    if (!response.ok) {
        const message = await response.text();
        throw new Error(message || `Failed to list directory: ${response.status}`);
    }

    const payload = await response.json();
    const data = Array.isArray(payload?.data)
        ? payload.data.map((entry: any) => {
              const attr = entry?.attributes ?? {};
              return {
                  name: String(attr.name ?? ''),
                  mode: String(attr.mode ?? ''),
                  modeBits: String(attr.mode_bits ?? ''),
                  size: Number(attr.size ?? 0),
                  isFile: Boolean(attr.is_file),
                  isSymlink: Boolean(attr.is_symlink),
                  mimetype: String(attr.mimetype ?? ''),
                  createdAt: String(attr.created_at ?? ''),
                  modifiedAt: String(attr.modified_at ?? ''),
              } as PteroFileEntry;
          })
        : [];

    return { data };
}

/**
 * False only when the parent directory could be listed and does not contain the file;
 * a failing listing counts as "exists" so the caller keeps reporting the original error.
 */
async function fileExists(serverId: string, filePath: string, apiKey: string): Promise<boolean> {
    const path = ensureLeadingSlash(filePath);
    const slash = path.lastIndexOf('/');
    const directory = path.slice(0, slash) || '/';
    const name = path.slice(slash + 1);
    try {
        const { data } = await listDirectory(serverId, directory, apiKey);
        return data.some((entry) => entry.isFile && entry.name === name);
    } catch {
        return true;
    }
}

export async function readFile(
    serverId: string,
    filePath: string,
    apiKey: string,
): Promise<string> {
    const PANEL_URL = process.env.NEXT_PUBLIC_PTERODACTYL_URL;
    assertConfig(apiKey);
    const safePath = encodeURIComponent(ensureLeadingSlash(filePath));
    const response = await fetch(
        `${PANEL_URL}/api/client/servers/${serverId}/files/contents?file=${safePath}`,
        {
            headers: {
                ...buildHeaders(apiKey),
                Accept: 'text/plain',
            },
        },
    );

    if (response.status === 404) {
        throw new FileNotFoundError(filePath);
    }

    if (!response.ok) {
        const message = await response.text();
        // The panel answers a missing file with a 500 (DaemonConnectionException), so the status
        // alone can't tell "missing" from a real daemon failure: ask the directory listing.
        if (!(await fileExists(serverId, filePath, apiKey))) {
            throw new FileNotFoundError(filePath);
        }
        throw new Error(message || `Failed to read file: ${response.status}`);
    }

    return response.text();
}

export async function writeFile(
    serverId: string,
    filePath: string,
    content: string,
    apiKey: string,
): Promise<void> {
    const PANEL_URL = process.env.NEXT_PUBLIC_PTERODACTYL_URL;
    assertConfig(apiKey);
    const safePath = encodeURIComponent(ensureLeadingSlash(filePath));
    const response = await fetch(
        `${PANEL_URL}/api/client/servers/${serverId}/files/write?file=${safePath}`,
        {
            method: 'POST',
            headers: {
                ...buildHeaders(apiKey),
                'Content-Type': 'text/plain',
            },
            body: content,
        },
    );

    if (!response.ok) {
        const message = await response.text();
        throw new Error(message || `Failed to write file: ${response.status}`);
    }
}

export async function getDownloadUrl(
    serverId: string,
    filePath: string,
    apiKey: string,
): Promise<string> {
    const PANEL_URL = process.env.NEXT_PUBLIC_PTERODACTYL_URL;
    assertConfig(apiKey);
    const safePath = encodeURIComponent(ensureLeadingSlash(filePath));
    const response = await fetch(
        `${PANEL_URL}/api/client/servers/${serverId}/files/download?file=${safePath}`,
        {
            headers: buildHeaders(apiKey),
        },
    );

    if (!response.ok) {
        const message = await response.text();
        throw new Error(message || `Failed to request download: ${response.status}`);
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
        const data = await response.json();
        const url = data?.attributes?.url;
        if (!url) {
            throw new Error('Download URL missing in response');
        }
        return url;
    }

    const blob = await response.blob();
    return URL.createObjectURL(blob);
}

export type UploadProgressHandler = (percent: number) => void;

export function isUploadAbortedError(error: unknown): error is UploadAbortedError {
    return error instanceof UploadAbortedError;
}

export function isFileUploadError(error: unknown): error is FileUploadError {
    return error instanceof FileUploadError;
}

const FILE_TOO_LARGE_PATTERN =
    /\b(?:too large|larger than\b.*?\b(?:file\s+|upload\s+)?size|max(?:imum)?\s+(?:file\s+|upload\s+|body\s+)+(?:size|limit)|exceeds?\s+(?:the\s+)?(?:(?:max(?:imum)?|allowed)\s+)?(?:(?:file|upload|body)\s+)+(?:size|limit)|(?:file|upload)\s+size\s+limit|upload\s+limit|maxbytes)/i;

function extractErrorMessage(responseText: string): string | undefined {
    const trimmed = responseText.trim();
    if (!trimmed) return undefined;

    try {
        const parsed = JSON.parse(trimmed) as {
            error?: unknown;
            message?: unknown;
            errors?: Array<{ detail?: unknown; message?: unknown }>;
        };

        if (typeof parsed.error === 'string' && parsed.error.trim()) {
            return parsed.error.trim();
        }
        if (typeof parsed.message === 'string' && parsed.message.trim()) {
            return parsed.message.trim();
        }
        if (Array.isArray(parsed.errors)) {
            const firstDetail = parsed.errors
                .map((item) =>
                    typeof item?.detail === 'string'
                        ? item.detail.trim()
                        : typeof item?.message === 'string'
                          ? item.message.trim()
                          : '',
                )
                .find(Boolean);
            if (firstDetail) {
                return firstDetail;
            }
        }
    } catch {
        // Ignore raw HTML error pages from reverse proxies; preserve plain text messages
        if (!/^<!doctype html|^<html[\s>]/i.test(trimmed) && !/<[a-z][\s\S]*>/i.test(trimmed)) {
            return trimmed.slice(0, 300);
        }
    }

    return undefined;
}

function createUploadResponseError(status: number, responseText: string): FileUploadError {
    const serverMessage = extractErrorMessage(responseText);
    const matchesSizeLimitText = FILE_TOO_LARGE_PATTERN.test(serverMessage ?? responseText);

    if (status === 413 || (status === 400 && matchesSizeLimitText)) {
        return new FileUploadError(
            serverMessage || `Upload failed: file exceeds maximum allowed size (HTTP ${status})`,
            {
                code: 'FILE_TOO_LARGE',
                status,
                serverMessage,
            },
        );
    }

    if (status === 400) {
        return new FileUploadError(serverMessage || `Upload rejected by server (HTTP ${status})`, {
            code: 'BAD_REQUEST',
            status,
            serverMessage,
        });
    }

    return new FileUploadError(serverMessage || `Upload failed with status ${status}`, {
        code: 'HTTP_ERROR',
        status,
        serverMessage,
    });
}

export function uploadFiles(
    serverId: string,
    directory: string,
    files: FileList | File[],
    apiKey: string,
    onProgress?: UploadProgressHandler,
): UploadRequest {
    const PANEL_URL = process.env.NEXT_PUBLIC_PTERODACTYL_URL;
    assertConfig(apiKey);

    // Normalize directory: ensure leading slash, remove trailing slash (except for root)
    let normalizedDir = directory || '/';
    if (!normalizedDir.startsWith('/')) {
        normalizedDir = '/' + normalizedDir;
    }
    if (normalizedDir !== '/' && normalizedDir.endsWith('/')) {
        normalizedDir = normalizedDir.slice(0, -1);
    }

    const list = Array.isArray(files) ? files : Array.from(files);
    const formData = new FormData();
    list.forEach((file) => formData.append('files', file));
    formData.append('directory', normalizedDir);

    const abortController = new AbortController();
    let xhr: XMLHttpRequest | null = null;

    const abort = () => {
        abortController.abort();
        xhr?.abort();
    };

    const promise = (async () => {
        try {
            const safeDirectory = encodeURIComponent(normalizedDir);
            const signedResponse = await fetch(
                `${PANEL_URL}/api/client/servers/${serverId}/files/upload?directory=${safeDirectory}`,
                {
                    headers: buildHeaders(apiKey),
                    signal: abortController.signal,
                },
            );

            if (!signedResponse.ok) {
                const responseText = await signedResponse.text();
                const serverMessage = extractErrorMessage(responseText);
                throw new FileUploadError(
                    serverMessage || `Failed to get upload URL: ${signedResponse.status}`,
                    {
                        code: 'HTTP_ERROR',
                        status: signedResponse.status,
                        serverMessage,
                    },
                );
            }

            const signedData = await signedResponse.json();
            const signedUrl = signedData?.attributes?.url as string | undefined;
            if (!signedUrl) {
                throw new Error('Signed upload URL missing in response');
            }

            const uploadUrl = new URL(signedUrl);
            uploadUrl.searchParams.set('directory', normalizedDir);

            await new Promise<void>((resolve, reject) => {
                xhr = new XMLHttpRequest();
                xhr.open('POST', uploadUrl.toString());

                xhr.upload.onprogress = (event) => {
                    if (event.lengthComputable && onProgress) {
                        onProgress(Math.round((event.loaded / event.total) * 100));
                    }
                };

                xhr.onload = () => {
                    if (xhr && xhr.status >= 200 && xhr.status < 300) {
                        onProgress?.(100);
                        resolve();
                    } else {
                        const status = xhr?.status ?? 0;
                        let responseText = '';
                        try {
                            responseText = xhr?.responseText ?? '';
                        } catch {
                            responseText = '';
                        }
                        reject(createUploadResponseError(status, responseText));
                    }
                };

                xhr.onerror = () =>
                    reject(
                        new FileUploadError('Upload failed', {
                            code: 'NETWORK_ERROR',
                            status: 0,
                        }),
                    );
                xhr.onabort = () => reject(new UploadAbortedError());

                if (abortController.signal.aborted) {
                    xhr.abort();
                    return;
                }

                xhr.send(formData);
            });
        } catch (error) {
            if (
                abortController.signal.aborted ||
                (error instanceof DOMException && error.name === 'AbortError') ||
                isUploadAbortedError(error)
            ) {
                throw new UploadAbortedError();
            }

            throw error;
        }
    })();

    return { promise, abort };
}

function normalizeDirectoryRoot(directory: string) {
    if (!directory || directory === '/') {
        return '/';
    }

    const ensured = ensureLeadingSlash(directory);
    return ensured.endsWith('/') ? ensured : `${ensured}/`;
}

export async function renameEntry(
    serverId: string,
    directory: string,
    from: string,
    to: string,
    apiKey: string,
): Promise<void> {
    const PANEL_URL = process.env.NEXT_PUBLIC_PTERODACTYL_URL;
    assertConfig(apiKey);
    const response = await fetch(`${PANEL_URL}/api/client/servers/${serverId}/files/rename`, {
        method: 'PUT',
        headers: {
            ...buildHeaders(apiKey),
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            root: normalizeDirectoryRoot(directory),
            files: [{ from, to }],
        }),
    });

    if (!response.ok) {
        const message = await response.text();
        throw new Error(message || `Failed to rename entry: ${response.status}`);
    }
}

export async function deleteEntry(
    serverId: string,
    directory: string,
    name: string,
    apiKey: string,
): Promise<void> {
    const PANEL_URL = process.env.NEXT_PUBLIC_PTERODACTYL_URL;
    assertConfig(apiKey);
    const response = await fetch(`${PANEL_URL}/api/client/servers/${serverId}/files/delete`, {
        method: 'POST',
        headers: {
            ...buildHeaders(apiKey),
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            root: normalizeDirectoryRoot(directory),
            files: [name],
        }),
    });

    if (!response.ok) {
        const message = await response.text();
        throw new Error(message || `Failed to delete entry: ${response.status}`);
    }
}

export async function createFolder(
    serverId: string,
    directory: string,
    name: string,
    apiKey: string,
): Promise<void> {
    const PANEL_URL = process.env.NEXT_PUBLIC_PTERODACTYL_URL;
    assertConfig(apiKey);
    const response = await fetch(
        `${PANEL_URL}/api/client/servers/${serverId}/files/create-folder`,
        {
            method: 'POST',
            headers: {
                ...buildHeaders(apiKey),
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                root: normalizeDirectoryRoot(directory),
                name,
            }),
        },
    );

    if (!response.ok) {
        const message = await response.text();
        throw new Error(message || `Failed to create folder: ${response.status}`);
    }
}
