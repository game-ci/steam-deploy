import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as core from '@actions/core';
import * as exec from '@actions/exec';

const INSTALLER_BASE_URL = 'https://steamcdn-a.akamaihd.net/client/installer';
const LINUX32_LOADER_PATHS = ['/lib/ld-linux.so.2', '/lib32/ld-linux.so.2'];
const LINUX32_PACKAGES = ['libc6-i386', 'lib32gcc-s1', 'lib32stdc++6'];

async function ensureLinux32BitRuntime(): Promise<void> {
  if (process.platform !== 'linux' || process.arch !== 'x64') return;

  // Native SteamCMD execution replaced the Docker path in PR #98 to avoid
  // Docker's seccomp failure on ubuntu-26.04. That moved the dependency on
  // Valve's 32-bit ELF runtime onto the runner; hosted images had it already,
  // while minimal self-hosted images may not. Provision it before launch.
  for (const loaderPath of LINUX32_LOADER_PATHS) {
    try {
      await fs.access(loaderPath);
      return;
    } catch {
      // Continue to the package manager when SteamCMD's 32-bit ELF loader is absent.
    }
  }

  let osRelease: string;
  try {
    osRelease = await fs.readFile('/etc/os-release', 'utf8');
  } catch {
    throw new Error(
      'SteamCMD requires a Linux 32-bit runtime, but this runner is missing /lib/ld-linux.so.2 and its Linux distribution could not be identified.',
    );
  }

  const distroId = /^ID=(?:"?)([^"\n]+)(?:"?)$/m.exec(osRelease)?.[1]?.toLowerCase();
  if (distroId !== 'ubuntu' && distroId !== 'debian') {
    throw new Error(
      `SteamCMD requires a Linux 32-bit runtime (/lib/ld-linux.so.2), which is missing. Automatic setup supports Debian/Ubuntu; detected ${distroId || 'an unknown distribution'}.`,
    );
  }

  const isRoot = process.getuid?.() === 0;
  const command = isRoot ? 'apt-get' : 'sudo';
  const prefix = isRoot ? [] : ['-n', 'apt-get'];

  core.info('SteamCMD needs its 32-bit Linux runtime; installing Debian/Ubuntu runtime packages.');
  try {
    await exec.exec(command, [...prefix, 'update']);
    await exec.exec(command, [...prefix, 'install', '-y', ...LINUX32_PACKAGES]);
  } catch (error) {
    throw new Error(
      `SteamCMD requires ${LINUX32_PACKAGES.join(', ')}, but automatic installation failed. Run the action as root or with passwordless sudo on this Debian/Ubuntu runner. Details: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  for (const loaderPath of LINUX32_LOADER_PATHS) {
    try {
      await fs.access(loaderPath);
      return;
    } catch {
      // Check the alternate common loader location before reporting failure.
    }
  }

  throw new Error(
    `Installed ${LINUX32_PACKAGES.join(', ')}, but SteamCMD's 32-bit loader is still missing. Check the runner's architecture and package repositories.`,
  );
}

export interface SteamCmdLayout {
  /** Valve's official installer archive for this platform. */
  url: string;
  /** The executable to run once the archive is extracted into installDir. */
  executable: string;
  /**
   * Where this steamcmd reads config/config.vdf from. Passed to the CLI as
   * STEAM_HOME so a configVdf session lands where steamcmd actually looks
   * for it - this differs per platform and is not always ~/Steam.
   */
  steamHome: string;
  /**
   * Environment overrides for every steamcmd process. On Linux and macOS
   * steamcmd keeps its session under $HOME, so HOME points at the per-run
   * home directory. On Windows it keeps it in installDir instead.
   */
  env: Record<string, string>;
}

export interface SteamCmdInstall extends SteamCmdLayout {
  /** Per-run directory that holds steamcmd and its Steam session. */
  root: string;
}

/**
 * Describes Valve's own steamcmd distribution for a given platform. Paths
 * were confirmed on GitHub-hosted ubuntu-24.04, ubuntu-26.04, macos and
 * windows runners, including with HOME pointed at homeDir.
 */
export function steamCmdLayoutFor(
  platform: NodeJS.Platform,
  installDir: string,
  homeDir: string,
): SteamCmdLayout {
  switch (platform) {
    case 'win32':
      return {
        url: `${INSTALLER_BASE_URL}/steamcmd.zip`,
        executable: path.join(installDir, 'steamcmd.exe'),
        steamHome: installDir,
        env: {},
      };
    case 'darwin':
      return {
        url: `${INSTALLER_BASE_URL}/steamcmd_osx.tar.gz`,
        executable: path.join(installDir, 'steamcmd.sh'),
        steamHome: path.join(homeDir, 'Library', 'Application Support', 'Steam'),
        env: { HOME: homeDir },
      };
    default:
      return {
        url: `${INSTALLER_BASE_URL}/steamcmd_linux.tar.gz`,
        executable: path.join(installDir, 'steamcmd.sh'),
        steamHome: path.join(homeDir, 'Steam'),
        env: { HOME: homeDir },
      };
  }
}

/**
 * Installs Valve's official steamcmd natively on the runner and updates it
 * to the latest version, so the CLI can run it in local mode instead of
 * through Docker.
 *
 * Running steamcmd in a container breaks on Docker 29.4.2 (the version on
 * GitHub's ubuntu-26.04 runner image): its default seccomp profile blocks
 * AF_ALG sockets, and steamcmd then fails its self-update with "Steamcmd
 * needs to be online to update". Running it natively avoids the container
 * entirely and works on every GitHub-hosted runner OS.
 *
 * steamcmd and its Steam home live in a new per-run directory, so the login
 * session it stores in config/config.vdf never lands in the runner user's
 * real home. Call removeSteamCmd() when the deployment is done.
 */
export async function installSteamCmd(): Promise<SteamCmdInstall> {
  const root = await fs.mkdtemp(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'steamcmd-'));
  const installDir = path.join(root, 'install');
  const homeDir = path.join(root, 'home');
  const steamCmd = { root, ...steamCmdLayoutFor(process.platform, installDir, homeDir) };

  try {
    await fs.mkdir(installDir, { recursive: true });
    await fs.mkdir(homeDir, { recursive: true });
    await ensureLinux32BitRuntime();

    core.info(`Downloading steamcmd from ${steamCmd.url}`);
    const response = await fetch(steamCmd.url);
    if (!response.ok) {
      throw new Error(`Failed to download steamcmd: ${steamCmd.url} returned ${response.status}.`);
    }

    const archive = path.join(root, path.basename(steamCmd.url));
    await fs.writeFile(archive, new Uint8Array(await response.arrayBuffer()));

    // Windows' bundled bsdtar extracts zip archives; Git for Windows' GNU tar,
    // which can come first in PATH, cannot.
    const tar =
      process.platform === 'win32'
        ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
        : 'tar';
    // Valve's archive stores its files as uid 5020 with steamcmd.sh at 0764.
    // A root job (e.g. in a container) would keep that owner, and steamcmd.sh
    // would then not count as executable for root.
    const tarArgs =
      process.platform === 'win32'
        ? ['-xf', archive, '-C', installDir]
        : ['--no-same-owner', '-xf', archive, '-C', installDir];
    await exec.exec(tar, tarArgs);
    await fs.rm(archive);

    // The first run downloads the latest steamcmd and replaces itself. On
    // Windows that run exits non-zero after the self-update, so a second run
    // confirms the updated steamcmd starts cleanly.
    for (let attempt = 1; ; attempt += 1) {
      const exitCode = await exec.exec(steamCmd.executable, ['+quit'], {
        env: { ...process.env, ...steamCmd.env } as Record<string, string>,
        ignoreReturnCode: true,
      });
      if (exitCode === 0) break;
      if (attempt === 2) {
        throw new Error(`steamcmd failed to update to the latest version (exit code ${exitCode}).`);
      }
    }
  } catch (error) {
    await removeSteamCmd(steamCmd);
    throw error;
  }

  return steamCmd;
}

/**
 * Removes steamcmd and its Steam home, including the login session in
 * config/config.vdf, so a later job on a persistent self-hosted runner
 * cannot reuse it.
 */
export async function removeSteamCmd(steamCmd: SteamCmdInstall): Promise<void> {
  // Retries cover EBUSY and EPERM while Windows still holds a lock on a file
  // that steamcmd just closed.
  await fs.rm(steamCmd.root, { recursive: true, force: true, maxRetries: 5 });
}
