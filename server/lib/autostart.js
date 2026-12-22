const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const SUPPORTED_PLATFORMS = new Set(['linux', 'darwin', 'win32']);

function getLinuxAutostartPaths(homeDir = os.homedir(), env = process.env) {
  const xdgConfig =
    (env && env.XDG_CONFIG_HOME) || path.join(homeDir, '.config');
  return {
    systemdUnitPath: path.join(
      xdgConfig,
      'systemd',
      'user',
      'airbridge.service',
    ),
    xdgDesktopPath: path.join(xdgConfig, 'autostart', 'airbridge.desktop'),
  };
}

function getMacAutostartPath(homeDir = os.homedir()) {
  return path.join(
    homeDir,
    'Library',
    'LaunchAgents',
    'com.airbridge.server.plist',
  );
}

function getWindowsAutostartPath(homeDir = os.homedir(), env = process.env) {
  const appData =
    (env && env.APPDATA) || path.join(homeDir, 'AppData', 'Roaming');
  return path.join(
    appData,
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup',
    'AirBridge.vbs',
  );
}

function getAutostartStatus(options = {}) {
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();
  const env = options.env || process.env;
  const fsImpl = options.fsImpl || fs;

  if (!SUPPORTED_PLATFORMS.has(platform)) {
    return {
      supported: false,
      enabled: false,
      platform,
      method: 'unsupported',
      path: null,
    };
  }

  if (platform === 'linux') {
    const { systemdUnitPath, xdgDesktopPath } = getLinuxAutostartPaths(
      homeDir,
      env,
    );
    if (fsImpl.existsSync(systemdUnitPath)) {
      return {
        supported: true,
        enabled: true,
        platform,
        method: 'systemd-user',
        path: systemdUnitPath,
      };
    }
    if (fsImpl.existsSync(xdgDesktopPath)) {
      return {
        supported: true,
        enabled: true,
        platform,
        method: 'xdg-autostart',
        path: xdgDesktopPath,
      };
    }
    return {
      supported: true,
      enabled: false,
      platform,
      method: 'systemd-user',
      path: systemdUnitPath,
    };
  }

  if (platform === 'darwin') {
    const plistPath = getMacAutostartPath(homeDir);
    return {
      supported: true,
      enabled: fsImpl.existsSync(plistPath),
      platform,
      method: 'launchd',
      path: plistPath,
    };
  }

  const vbsPath = getWindowsAutostartPath(homeDir, env);
  return {
    supported: true,
    enabled: fsImpl.existsSync(vbsPath),
    platform,
    method: 'windows-startup',
    path: vbsPath,
  };
}

function runScript(command, args, { cwd, env, execFileImpl = execFile }) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      command,
      args,
      {
        cwd,
        env,
        timeout: 20000,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail =
            (stderr && String(stderr).trim()) ||
            (stdout && String(stdout).trim()) ||
            err.message;
          reject(new Error(detail || 'Service script execution failed'));
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

async function setAutostartEnabled(enabled, options = {}) {
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || os.homedir();
  const env = options.env || process.env;
  const projectRoot = options.projectRoot || path.resolve(__dirname, '../..');
  const fsImpl = options.fsImpl || fs;
  const execFileImpl = options.execFileImpl || execFile;

  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new Error(`Auto-start is not supported on platform: ${platform}`);
  }

  const scriptEnv = {
    ...env,
    AIRBRIDGE_NONINTERACTIVE: '1',
  };

  if (platform === 'linux') {
    const scriptName = enabled
      ? 'install-service-linux.sh'
      : 'uninstall-service-linux.sh';
    const scriptPath = path.join(projectRoot, scriptName);
    if (!fsImpl.existsSync(scriptPath)) {
      throw new Error(`Missing Linux service script: ${scriptName}`);
    }
    const args = enabled
      ? [scriptPath, '--no-context-menu', '--no-open', '--no-start']
      : [scriptPath, '--keep-running'];
    await runScript('bash', args, {
      cwd: projectRoot,
      env: scriptEnv,
      execFileImpl,
    });
  } else if (platform === 'darwin') {
    const scriptName = enabled ? 'install-service.sh' : 'uninstall-service.sh';
    const scriptPath = path.join(projectRoot, scriptName);
    if (!fsImpl.existsSync(scriptPath)) {
      throw new Error(`Missing macOS service script: ${scriptName}`);
    }
    const args = enabled
      ? [scriptPath, '--no-context-menu', '--no-open', '--no-start']
      : [scriptPath, '--keep-running'];
    await runScript('bash', args, {
      cwd: projectRoot,
      env: scriptEnv,
      execFileImpl,
    });
  } else if (platform === 'win32') {
    const scriptName = enabled
      ? 'install-service-windows.bat'
      : 'uninstall-service-windows.bat';
    const scriptPath = path.join(projectRoot, scriptName);
    if (!fsImpl.existsSync(scriptPath)) {
      throw new Error(`Missing Windows service script: ${scriptName}`);
    }
    const args = enabled
      ? ['/c', scriptPath, '--no-context-menu', '--no-pause', '--no-start']
      : ['/c', scriptPath, '--no-pause', '--keep-running'];
    await runScript('cmd.exe', args, {
      cwd: projectRoot,
      env: scriptEnv,
      execFileImpl,
    });
  }

  return getAutostartStatus({ platform, homeDir, env, fsImpl });
}

module.exports = {
  getLinuxAutostartPaths,
  getMacAutostartPath,
  getWindowsAutostartPath,
  getAutostartStatus,
  setAutostartEnabled,
};
