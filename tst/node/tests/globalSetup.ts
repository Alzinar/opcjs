/**
 * Vitest global setup for the integration tests in Node.js (this package) and Chromium (tst/web).
 *
 * Starts the RefServers (see ref/README.md) before any test runs and shuts them down once all
 * tests have completed. No test is allowed to proceed until each server prints "Server started."
 * to its standard output.
 *
 * Set the environment variable OPCUA_EXTERNAL_SERVER=1 to skip the automatic
 * server lifecycle management. This is useful when you want to start and
 * debug the server yourself before running the tests, e.g.:
 *
 *   OPCUA_EXTERNAL_SERVER=1 npm test
 */

import { spawn, type ChildProcess } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

type RefServer = {
    name: string;
    /** Folder below ref/, which is the working directory of the server. */
    directory: string;
    command: string;
    args: string[];
    /** Matches the command lines of the server, including one that an interrupted run left behind. */
    processPattern: string;
};

/** `dotnet run` starts the built executable as a separate process, which has to be stopped as well. */
function dotnetServer(directory: string): RefServer {
    const executable = path.basename(directory);
    return {
        name: directory,
        directory,
        command: 'dotnet',
        args: ['run'],
        processPattern: `${directory}/bin/.*/${executable}$`,
    };
}

const refServers: RefServer[] = [
    dotnetServer('uaNet1/RefServer'),
    dotnetServer('uaNet2/RefServer'),
    {
        name: 'opcjs/RefServer',
        directory: 'opcjs/RefServer',
        command: 'node',
        args: [path.resolve(__dirname, '../../../ref/opcjs/RefServer/dist/index.js')],
        processPattern: 'opcjs/RefServer/dist/index\\.js',
    },
];

let processes: ChildProcess[] = [];

const serverLogging = process.env.OPCUA_SERVER_LOGGING === '1';

function now(): string {
    const d = new Date();
    const p2 = (n: number) => String(n).padStart(2, '0');
    const p3 = (n: number) => String(n).padStart(3, '0');
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ` +
        `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${p3(d.getMilliseconds())}`;
}

function log(level: string, component: string, msg: string): void {
    if (serverLogging) {
        process.stdout.write(`${now()} [${level}] [${component}] ${msg}\n`);
    }
}

function prefixLines(text: string, level: string, component: string): string {
    const ts = now();
    return text
        .split('\n')
        .map((line, i, arr) =>
            // Skip the empty string produced by a trailing newline.
            i === arr.length - 1 && line === '' ? '' : `${ts} [${level}] [${component}] ${line}`
        )
        .join('\n');
}

function startServer(
    name: string,
    command: string,
    args: string[],
    cwd: string,
    readyMarker: string,
): Promise<ChildProcess> {
    return new Promise<ChildProcess>((resolve, reject) => {
        let started = false;

        const proc = spawn(command, args, {
            cwd,
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        const startupTimeout = setTimeout(() => {
            if (!started) {
                reject(new Error(`Timed out waiting 60 s for "${readyMarker}" from ${name}`));
            }
        }, 60_000);

        proc.stdout!.on('data', (chunk: Buffer) => {
            const text = chunk.toString();
            if (serverLogging) {
                process.stderr.write(prefixLines(text, 'DEBUG', name));
            }
            if (!started && text.includes(readyMarker)) {
                started = true;
                clearTimeout(startupTimeout);
                log('DEBUG', 'globalSetup', `${name} is ready.`);
                resolve(proc);
            }
        });

        proc.stderr!.on('data', (chunk: Buffer) => {
            if (serverLogging) {
                process.stderr.write(prefixLines(chunk.toString(), 'WARN', name));
            }
        });

        proc.on('error', (err) => {
            clearTimeout(startupTimeout);
            if (!started) {
                reject(new Error(`Failed to start ${name}: ${err.message}`));
            }
        });

        proc.on('exit', (code) => {
            clearTimeout(startupTimeout);
            // Only reject if the process exits before startup completed.
            if (!started) {
                reject(new Error(`${name} exited unexpectedly with code ${code}`));
            }
        });
    });
}

async function killLeftovers(pattern: string): Promise<void> {
    await new Promise<void>((resolve) => {
        const killer = spawn('pkill', ['-9', '-f', pattern], { stdio: 'ignore' });
        killer.on('exit', () => resolve());
        killer.on('error', () => resolve()); // pkill not available on all platforms
    });
}

export async function setup(): Promise<void> {
    if (process.env.OPCUA_EXTERNAL_SERVER === '1') {
        console.log('[globalSetup] OPCUA_EXTERNAL_SERVER=1 – skipping server start. Tests requiring a server will fail if none is running.');
        return;
    }

    log('DEBUG', 'globalSetup', 'Killing any leftover server processes...');
    await Promise.all(refServers.map(({ processPattern }) => killLeftovers(processPattern)));
    // Give the OS a moment to release the ports.
    await new Promise<void>((resolve) => setTimeout(resolve, 500));

    log('DEBUG', 'globalSetup', 'Starting the RefServers...');
    const results = await Promise.allSettled(refServers.map(({ name, directory, command, args }) =>
        startServer(name, command, args, path.resolve(__dirname, '../../../ref', directory), 'Server started.')));
    processes = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) {
        await stopServers();
        throw failure.reason;
    }
}

async function stopServers(): Promise<void> {
    const running = processes;
    processes = [];
    await Promise.all(running.map((proc) => new Promise<void>((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
            resolve();
            return;
        }
        proc.on('exit', () => resolve());
        proc.kill('SIGKILL');
    })));
    await Promise.all(refServers.map(({ processPattern }) => killLeftovers(processPattern)));
    log('DEBUG', 'globalSetup', 'RefServers stopped.');
}

export async function teardown(): Promise<void> {
    if (process.env.OPCUA_EXTERNAL_SERVER === '1') {
        return;
    }
    await stopServers();
}
