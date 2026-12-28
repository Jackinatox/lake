import { createServer } from 'node:net';
import { existsSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const linked = existsSync('.git') && statSync('.git').isFile();

function availablePort(preferred) {
    return new Promise((resolve, reject) => {
        const server = createServer();
        server.once('error', reject);
        server.listen(preferred, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

if (linked) {
    // Let Next parse explicit port flags, but use the same value for both URL settings.
    const flag = args.findIndex((arg) => /^(-p|--port)(=|$)|^-p\d/.test(arg));
    const requested =
        flag === -1 ? process.env.PORT : args[flag].replace(/^(--port|-p)=?/, '') || args[flag + 1];
    let port;
    if (requested !== undefined) {
        port = Number(requested);
        if (!Number.isInteger(port) || port < 1 || port > 65535)
            throw new Error('Invalid dev port');
    } else {
        const preferred = 10000 + Number(Bun.hash(process.cwd()) % 10000n);
        try {
            port = await availablePort(preferred);
        } catch (error) {
            if (error.code !== 'EADDRINUSE') throw error;
            port = await availablePort(0);
        }
    }
    if (flag === -1) args.push('--port', String(port));
    if (!args.some((arg) => /^(-H|--hostname)(=|$)/.test(arg)))
        args.push('--hostname', '127.0.0.1');
    const origin = 'http://localhost:' + port;
    Object.assign(process.env, {
        LAKE_DEV_PORT: String(port),
        PORT: String(port),
        BETTER_AUTH_URL: origin,
        NEXT_PUBLIC_APP_URL: origin,
    });
    console.log('Lake worktree login — ' + origin + '/api/dev/login?user=agent-' + port);
}

const child = spawn('bun', ['run', '--bun', 'next', 'dev', ...args], { stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('exit', (code, signal) => process.exit(code ?? (signal === 'SIGINT' ? 130 : 1)));
