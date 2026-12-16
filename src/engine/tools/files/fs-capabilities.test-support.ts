// Runtime capability probes for filesystem semantics the tools tests assume.
//
// The old guards guessed from `process.platform` and uid, which is not enough on a
// host whose repo Temp lives on a permission-ignoring FUSE/NTFS mount: this repo's
// `/run/media/...` checkout is `fuseblk` where `chmod` is a no-op (`stat` always says
// 0777) and Windows-only name rules reject `"` and `\` with EINVAL even though
// `process.platform` is `linux`. Each probe measures the ACTUAL operation on the
// caller's workdir instead, creates only its own uniquely named fixture, restores
// permissions before cleanup, and returns `false` when this mount cannot construct
// the state - the caller then skips ONLY the assertion/segment that needs it.
import { constants } from 'node:fs';
import {
    access,
    chmod,
    mkdir,
    readdir,
    rm,
    rmdir,
    stat,
    writeFile
} from 'node:fs/promises';
import { join } from 'node:path';

let probeCounter = 0;

const nextProbePath = (directory: string, label: string): string =>
    join(directory, `.harness-capability-${label}-${process.pid}-${(probeCounter += 1)}`);

// Whether chmod retains the requested permission bits (false on Windows, and on
// mounts like this repo's fuseblk Temp that report 0777 for every file).
export const probeModeBits = async (directory: string): Promise<boolean> => {
    const target = nextProbePath(directory, 'mode');

    try {
        await writeFile(target, 'x', 'utf8');
        await chmod(target, 0o755);

        return ((await stat(target)).mode & 0o7777) === 0o755;
    } catch {
        return false;
    } finally {
        await rm(target, { force: true }).catch(() => undefined);
    }
};

// Whether a 0000 directory mode actually makes `readdir` fail (unlistable dir).
export const probeModeBlocksDirectoryList = async (directory: string): Promise<boolean> => {
    const target = nextProbePath(directory, 'list');

    try {
        await mkdir(target, { recursive: true });
        await writeFile(join(target, 'probe.txt'), 'x', 'utf8');
        await chmod(target, 0o000);

        try {
            await readdir(target);

            return false;
        } catch {
            return true;
        }
    } catch {
        return false;
    } finally {
        await chmod(target, 0o700).catch(() => undefined);
        await rm(target, { recursive: true, force: true }).catch(() => undefined);
    }
};

// Whether a 0500 directory mode actually blocks creating an entry in it.
export const probeModeBlocksDirectoryWrite = async (directory: string): Promise<boolean> => {
    const target = nextProbePath(directory, 'write');

    try {
        await mkdir(target, { recursive: true });
        await chmod(target, 0o500);

        try {
            const child = join(target, 'probe.txt');
            await writeFile(child, 'x', 'utf8');
            await rm(child, { force: true }).catch(() => undefined);

            return false;
        } catch {
            return true;
        }
    } catch {
        return false;
    } finally {
        await chmod(target, 0o700).catch(() => undefined);
        await rm(target, { recursive: true, force: true }).catch(() => undefined);
    }
};

// Whether a 0500 directory mode actually blocks removing an empty child directory
// (the rmdir syscall proof in files.test.ts).
export const probeModeBlocksDirectoryRemove = async (directory: string): Promise<boolean> => {
    const parent = nextProbePath(directory, 'remove');
    const child = join(parent, 'empty');

    try {
        await mkdir(child, { recursive: true });
        await chmod(parent, 0o500);

        try {
            await rmdir(child);

            return false;
        } catch {
            return true;
        }
    } catch {
        return false;
    } finally {
        await chmod(parent, 0o700).catch(() => undefined);
        await rm(parent, { recursive: true, force: true }).catch(() => undefined);
    }
};

// Whether a 0000 file mode actually makes `access(R_OK)` fail (unreadable file).
// `assertFileSourceReadable` uses `access(R_OK)`, so probe that same operation.
export const probeModeBlocksFileRead = async (directory: string): Promise<boolean> => {
    const target = nextProbePath(directory, 'fileread');

    try {
        await writeFile(target, 'secret', 'utf8');
        await chmod(target, 0o000);

        try {
            await access(target, constants.R_OK);

            return false;
        } catch {
            return true;
        }
    } catch {
        return false;
    } finally {
        await chmod(target, 0o600).catch(() => undefined);
        await rm(target, { force: true }).catch(() => undefined);
    }
};

// Whether the mount accepts POSIX-only filename characters `"` and `\`. Both are
// legal on POSIX and rejected by Windows and ntfs-3g (EINVAL), which is the exact
// fixture shape the escape-heavy path/currency cases need.
export const probeEscapingFileName = async (directory: string): Promise<boolean> => {
    const target = `${nextProbePath(directory, 'escape')}"\\`;

    try {
        await writeFile(target, 'x', 'utf8');

        return true;
    } catch {
        return false;
    } finally {
        await rm(target, { force: true }).catch(() => undefined);
    }
};
