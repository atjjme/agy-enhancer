/**
 * Antigravity 增强器 - 终极安全守护服务 (Safe Background Service)
 * 
 * 特性：
 * 1. 0 侵入，0 破坏风险，绝不修改客户端原生文件
 * 2. 毫秒级极速响应：页面按 Ctrl+R 刷新后 0.2 秒内自动重新载入
 * 3. 实时文件监控：修改 src/agy-enhancer.js 保存瞬间，自动热同步到窗口
 * 4. 支持完全静默运行（无任何黑框窗口）
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const os = require('os');
const { execSync, exec, spawn } = require('child_process');

const GITHUB_REPO = 'atjjme/agy-enhancer';

function getAppVersion() {
  try {
    const versionPath = path.resolve(__dirname, '..', 'version.json');
    if (fs.existsSync(versionPath)) {
      const raw = fs.readFileSync(versionPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version) {
        const v = String(parsed.version).trim();
        return v.startsWith('v') ? v : `v${v}`;
      }
    }
  } catch (_) {}
  return 'v1.6.0';
}

const defaultAppData = process.env.APPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Roaming') : 'C:\\ProgramData');

const activePortFile = path.join(
  defaultAppData,
  'antigravity',
  'DevToolsActivePort'
);

const scrollPositionsFile = path.join(
  defaultAppData,
  'antigravity',
  'agy-scroll-positions.json'
);

const unreadStatesFile = path.join(
  defaultAppData,
  'antigravity',
  'agy-unread-states.json'
);

const logFile = path.join(
  defaultAppData,
  'antigravity',
  'agy-loader.log'
);

const configFile = path.join(
  defaultAppData,
  'antigravity',
  'agy-enhancer-config.json'
);

const localConfigFile = path.resolve(__dirname, 'agy-enhancer-config.json');
const fallbackConfigFile = path.resolve(__dirname, '../agy-enhancer-config.json');
const settingsHtmlFile = path.resolve(__dirname, '../settings.html');
const SETTINGS_PORT = 37210;

const DEFAULT_CONFIG = {
  ENABLE_MASTER: true,
  ENABLE_AUTOSTART: true,
  ENABLE_SYSTEM_TRAY: false,
  ENABLE_AUTO_UPDATE: true,
  ENABLE_STATUS_INDICATOR: true,
  ENABLE_CONTEXT_MENU: true,
  ENABLE_BLOCK_QUOTE_POPUP: true,
  ENABLE_BLOCK_FILE_EXPLORER: true,
  ENABLE_BLOCK_SIDEBAR_COPY: true,
  ENABLE_FORK_CONVERSATION: false,
  ENABLE_WORKTREE_MANAGEMENT: true,
  ENABLE_WORKTREE_AUTO_SYNC: true,
  ENABLE_PINNED_SUMMARY: true,
  ENABLE_NAV_BUTTONS: true,
  ENABLE_BLOCK_CHAT_BOTTOM_BUTTON: true,
  ENABLE_PROJECT_ARCHIVER: true,
  ENABLE_SCROLL_PERSISTENCE: true,
  ENABLE_SMART_UNREAD: false,
  UI_THEME: 'classic-default.html',
  UI_THEME_MODE: 'system',
  UI_LANG: 'zh-CN',
};

const MAX_LOG_SIZE = 3 * 1024 * 1024; // 3MB 日志上限

function log(...args) {
  const now = new Date();
  const time = now.toLocaleDateString() + ' ' + now.toTimeString().split(' ')[0] + '.' + String(now.getMilliseconds()).padStart(3, '0');
  const text = `[${time}] ` + args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
  console.log(text);
  try {
    if (fs.existsSync(logFile)) {
      const stats = fs.statSync(logFile);
      if (stats.size > MAX_LOG_SIZE) {
        const oldLog = logFile + '.old';
        if (fs.existsSync(oldLog)) {
          try { fs.unlinkSync(oldLog); } catch (e) {}
        }
        try { fs.renameSync(logFile, oldLog); } catch (e) {}
      }
    }
    fs.appendFileSync(logFile, text + '\n', 'utf8');
  } catch (e) {}
}

process.on('uncaughtException', (err) => {
  log('[UncaughtException]', err?.stack || err?.message || err);
});

process.on('unhandledRejection', (reason) => {
  log('[UnhandledRejection]', reason?.stack || reason?.message || reason);
});

let isShuttingDown = false;
let connectInterval = null;
let heartbeatInterval = null;

function stopPollingTimers() {
  if (connectInterval) {
    clearInterval(connectInterval);
    connectInterval = null;
  }
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  if (watchDebounceTimer) {
    clearTimeout(watchDebounceTimer);
    watchDebounceTimer = null;
  }
  if (configDebounceTimer) {
    clearTimeout(configDebounceTimer);
    configDebounceTimer = null;
  }
}

function gracefulDaemonExit() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  log('[Daemon Exit] Received termination signal, performing graceful cleanup...');
  stopPollingTimers();
  try { cleanupEnhancer(); } catch (_) {}
  try { manageSystemTray(false); } catch (_) {}
}

process.on('SIGINT', () => {
  gracefulDaemonExit();
  setTimeout(() => process.exit(0), 100);
});

process.on('SIGTERM', () => {
  gracefulDaemonExit();
  setTimeout(() => process.exit(0), 100);
});

log('=== Antigravity Enhancer daemon started ===');

const enhancerFile = path.resolve(__dirname, '../src/agy-enhancer.js');

let currentWs = null;
let lastPort = null;
let currentPageId = null;
let currentIsMainChat = false;
let isConnecting = false;
let lastHeartbeatInjectTime = 0;

function getStoredScrollPositions() {
  try {
    if (fs.existsSync(scrollPositionsFile)) {
      const raw = fs.readFileSync(scrollPositionsFile, 'utf8');
      return JSON.parse(raw);
    }
  } catch (e) {}
  return {};
}

function saveStoredScrollPositions(jsonStr) {
  try {
    fs.writeFileSync(scrollPositionsFile, jsonStr, 'utf8');
  } catch (e) {}
}

function getStoredUnreadStates() {
  try {
    if (fs.existsSync(unreadStatesFile)) {
      const raw = fs.readFileSync(unreadStatesFile, 'utf8');
      return JSON.parse(raw);
    }
  } catch (e) {}
  return {};
}

function saveStoredUnreadStates(jsonStr) {
  try {
    fs.writeFileSync(unreadStatesFile, jsonStr, 'utf8');
  } catch (e) {}
}

function getStartupShortcutInfo() {
  const startupDir = path.join(
    process.env.APPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Roaming') : 'C:\\ProgramData'),
    'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'
  );
  return {
    startupDir,
    shortcutPath: path.join(startupDir, 'AntigravityEnhancer.lnk'),
    legacyShortcutPath: path.join(startupDir, 'AntigravityReaderEnhancer.lnk')
  };
}

function isAutostartEnabled() {
  try {
    const { shortcutPath } = getStartupShortcutInfo();
    return fs.existsSync(shortcutPath);
  } catch (e) {
    return false;
  }
}

function setAutostart(enable) {
  try {
    const { shortcutPath, legacyShortcutPath } = getStartupShortcutInfo();
    if (fs.existsSync(legacyShortcutPath)) {
      try { fs.unlinkSync(legacyShortcutPath); } catch (e) {}
    }

    if (enable) {
      const vbsPath = path.resolve(__dirname, 'agy-enhancer.vbs');
      const exePath = path.resolve(__dirname, 'agy-enhancer.exe');
      const rootDir = path.resolve(__dirname, '..');
      const rootExe = path.resolve(rootDir, 'agy-enhancer.exe');
      const targetPath = fs.existsSync(rootExe) ? rootExe : (fs.existsSync(exePath) ? exePath : vbsPath);
      const iconPath = path.resolve(rootDir, 'assets', 'icon.ico');
      const psCmd = `$ws = New-Object -ComObject WScript.Shell; ` +
        `$shortcut = $ws.CreateShortcut('${shortcutPath.replace(/'/g, "''")}'); ` +
        `$shortcut.TargetPath = '${targetPath.replace(/'/g, "''")}'; ` +
        `$shortcut.WorkingDirectory = '${rootDir.replace(/'/g, "''")}'; ` +
        `if (Test-Path '${iconPath.replace(/'/g, "''")}') { $shortcut.IconLocation = '${iconPath.replace(/'/g, "''")},0' }; ` +
        `$shortcut.Description = 'Antigravity Enhancer Silent Service'; ` +
        `$shortcut.Save();`;
      execSync(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${psCmd}"`, { timeout: 3500 });
      log('[Autostart] Configured autostart shortcut pointing to: ' + targetPath);
      return true;
    } else {
      if (fs.existsSync(shortcutPath)) {
        fs.unlinkSync(shortcutPath);
        log('[Autostart] Removed autostart shortcut at: ' + shortcutPath);
      }
      return true;
    }
  } catch (e) {
    log('[Autostart Error]', e.message);
    return false;
  }
}

let lastShortcutCheckResult = null;
let lastShortcutAutoCheckTime = 0;
let cdpStatusReason = 'initializing';
let lastNoPortLogTime = 0;
let cachedProcessCdpInfo = { time: 0, running: false, port: null, userDataDir: null };

function normalizeStringArray(val) {
  if (Array.isArray(val)) return val.map(v => String(v)).filter(Boolean);
  if (typeof val === 'string' && val.trim()) return [val.trim()];
  return [];
}

function configureAntigravityShortcuts(enable = true) {
  const result = {
    enable: Boolean(enable),
    updated: [],
    alreadyConfigured: [],
    removed: [],
    errors: []
  };

  try {
    const modeFlag = enable ? '$true' : '$false';
    const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$enableMode = ${modeFlag}
$wsh = New-Object -ComObject WScript.Shell
$dirs = @(
  (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'),
  (Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar'),
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory')
) | Where-Object { $_ -and (Test-Path $_) }

$updated = New-Object System.Collections.Generic.List[string]
$alreadyConfigured = New-Object System.Collections.Generic.List[string]
$removed = New-Object System.Collections.Generic.List[string]
$errors = New-Object System.Collections.Generic.List[string]
$seen = New-Object System.Collections.Generic.HashSet[string] ([System.StringComparer]::OrdinalIgnoreCase)

foreach ($dir in $dirs) {
  $recurse = ($dir -like '*Start Menu\\Programs*')
  $files = if ($recurse) { Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue } else { Get-ChildItem -LiteralPath $dir -Filter '*.lnk' -ErrorAction SilentlyContinue }
  foreach ($f in $files) {
    if (-not $seen.Add($f.FullName)) { continue }
    try {
      $sc = $wsh.CreateShortcut($f.FullName)
      $target = [string]$sc.TargetPath
      if ($target -notmatch '\\\\antigravity\\.exe$') { continue }
      $args = [string]$sc.Arguments
      if ($enableMode) {
        if ($args -match '(?i)(?:^|\\s)--remote-debugging-port(?:=\\d+|\\s+\\d+)?(?:\\s|$)') {
          $alreadyConfigured.Add($f.FullName)
        } else {
          $newArgs = if ([string]::IsNullOrWhiteSpace($args)) { '--remote-debugging-port=0' } else { ($args.Trim() + ' --remote-debugging-port=0') }
          $sc.Arguments = $newArgs
          $sc.Save()
          $updated.Add($f.FullName)
        }
      } else {
        if ($args -match '(?i)--remote-debugging-port(?:=\\d+|\\s+\\d+)?') {
          $cleaned = [System.Text.RegularExpressions.Regex]::Replace($args, '(?i)(?:^|\\s+)--remote-debugging-port(?:=\\d+|\\s+\\d+)?', ' ').Trim()
          $cleaned = [System.Text.RegularExpressions.Regex]::Replace($cleaned, '\\s{2,}', ' ')
          $sc.Arguments = $cleaned
          $sc.Save()
          $removed.Add($f.FullName)
        }
      }
    } catch {
      $errors.Add(($f.FullName + ': ' + $_.Exception.Message))
    }
  }
}

[PSCustomObject]@{
  updated = @($updated)
  alreadyConfigured = @($alreadyConfigured)
  removed = @($removed)
  errors = @($errors)
} | ConvertTo-Json -Compress
`;
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const rawOut = execSync(`powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}`, {
      encoding: 'utf8',
      timeout: 6000
    }).trim();

    if (rawOut) {
      const parsed = JSON.parse(rawOut);
      result.updated = normalizeStringArray(parsed.updated);
      result.alreadyConfigured = normalizeStringArray(parsed.alreadyConfigured);
      result.removed = normalizeStringArray(parsed.removed);
      result.errors = normalizeStringArray(parsed.errors);
    }

    lastShortcutCheckResult = result;
    lastShortcutAutoCheckTime = Date.now();

    if (result.updated.length > 0) {
      log(`[CDP Shortcuts] Added --remote-debugging-port=0 to shortcuts: ${JSON.stringify(result.updated)}`);
    } else if (result.removed.length > 0) {
      log(`[CDP Shortcuts] Removed --remote-debugging-port from shortcuts: ${JSON.stringify(result.removed)}`);
    } else if (enable && result.alreadyConfigured.length > 0) {
      log(`[CDP Shortcuts] Verified ${result.alreadyConfigured.length} Antigravity shortcut(s) already configured.`);
    } else if (enable) {
      log('[CDP Shortcuts] No Antigravity.exe shortcuts found in Start Menu, TaskBar, or Desktop.');
    }
    if (result.errors.length > 0) {
      log(`[CDP Shortcuts Warning] Errors updating shortcuts: ${JSON.stringify(result.errors)}`);
    }
  } catch (e) {
    result.errors.push(e?.message || String(e));
    log('[CDP Shortcuts Error]', e?.message || e);
  }

  return result;
}

function isSystemTrayRunning() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq agy-tray.exe" /NH', { encoding: 'utf8', timeout: 2000 });
    return out.toLowerCase().includes('agy-tray.exe');
  } catch (e) {
    return false;
  }
}

function manageSystemTray(enable) {
  try {
    const trayExe = path.resolve(__dirname, 'agy-tray.exe');
    const trayCs = path.resolve(__dirname, '../src/tray.cs');
    const iconIco = path.resolve(__dirname, '../assets/icon.ico');
    const cscPath = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';

    if (enable) {
      if (!fs.existsSync(trayExe) && fs.existsSync(trayCs) && fs.existsSync(cscPath)) {
        try {
          execSync(`"${cscPath}" /nologo /target:winexe /win32icon:"${iconIco}" /out:"${trayExe}" "${trayCs}"`, { timeout: 8000 });
          log('[SystemTray] Auto-compiled agy-tray.exe successfully');
        } catch (compileErr) {
          log('[SystemTray Compile Error]', compileErr?.message || compileErr);
        }
      }

      if (!isSystemTrayRunning() && fs.existsSync(trayExe)) {
        const workingDir = path.dirname(trayExe);
        const psCmd = `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${trayExe.replace(/'/g, "''")}'; CurrentDirectory = '${workingDir.replace(/'/g, "''")}' }`;
        execSync(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${psCmd}"`, { timeout: 6000 });
        log('[SystemTray] Launched agy-tray.exe successfully via WMI');
      }
    } else {
      try {
        execSync('taskkill /f /im agy-tray.exe', { stdio: 'ignore' });
        log('[SystemTray] Terminated agy-tray.exe, completely freed memory');
      } catch (e) {}
    }
  } catch (err) {
    log('[SystemTray Manage Error]', err?.message || err);
  }
}

function getRawStoredConfig() {
  let rawConfig = {};
  try {
    if (fs.existsSync(configFile)) {
      rawConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } else if (fs.existsSync(localConfigFile)) {
      rawConfig = JSON.parse(fs.readFileSync(localConfigFile, 'utf8'));
    } else if (fs.existsSync(fallbackConfigFile)) {
      rawConfig = JSON.parse(fs.readFileSync(fallbackConfigFile, 'utf8'));
    }
  } catch (e) {}
  return (rawConfig && typeof rawConfig === 'object') ? rawConfig : {};
}

function getStoredConfig() {
  const rawConfig = getRawStoredConfig();

  const config = {};
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    if (typeof DEFAULT_CONFIG[key] === 'boolean') {
      config[key] = typeof rawConfig[key] === 'boolean' ? rawConfig[key] : DEFAULT_CONFIG[key];
    } else {
      config[key] = typeof rawConfig[key] === 'string' ? rawConfig[key] : DEFAULT_CONFIG[key];
    }
  }

  // 核心：开机自启状态动态与系统实际快捷方式存在性严格对齐
  config.ENABLE_AUTOSTART = isAutostartEnabled();

  return config;
}

let suppressConfigWatchUntil = 0;

function saveStoredConfig(newConfig) {
  try {
    const current = getStoredConfig();
    const merged = Object.assign({}, current, newConfig);
    const jsonStr = JSON.stringify(merged, null, 2);
    suppressConfigWatchUntil = Date.now() + 1000;
    try {
      const dir = path.dirname(configFile);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(configFile, jsonStr, 'utf8');
    } catch (e) {}
    try {
      fs.writeFileSync(localConfigFile, jsonStr, 'utf8');
    } catch (e) {}
    suppressConfigWatchUntil = Date.now() + 500;
    return merged;
  } catch (e) {
    log('[Config Save Error]', e?.message || e);
    return null;
  }
}

function resolveArtifactOnDisk(convoId, title) {
  const homeDir = os.homedir();
  const brainConvoDir = path.join(homeDir, '.gemini', 'antigravity', 'brain', convoId);
  if (!fs.existsSync(brainConvoDir)) {
    return path.join(homeDir, '.gemini', 'antigravity', 'brain');
  }
  try {
    const files = fs.readdirSync(brainConvoDir).filter(f => !f.endsWith('.metadata.json'));
    // 1. 如果 title 本身包含完整文件名 (例如 "封面 4K 超清版： thumbnail_4_4k.jpg")，优先正则提取其中的文件名直接查找
    const fnMatch = title.match(/([a-zA-Z0-9_-]+\.[a-zA-Z0-9]+)/);
    if (fnMatch) {
      const direct = files.find(f => f.toLowerCase() === fnMatch[1].toLowerCase());
      if (direct) return path.join(brainConvoDir, direct);
    }
    // 2. 规范化去除非字母数字字符精确匹配
    const norm = title.toLowerCase().replace(/[^a-z0-9]/g, '');
    let found = files.find(f => path.parse(f).name.toLowerCase().replace(/[^a-z0-9]/g, '') === norm);
    if (!found) {
      found = files.find(f => {
        const b = path.parse(f).name.toLowerCase().replace(/[^a-z0-9]/g, '');
        return (b.length >= 3 && norm.length >= 3 && (b.startsWith(norm) || norm.startsWith(b) || norm.includes(b) || b.includes(norm)));
      });
    }
    if (found) return path.join(brainConvoDir, found);
  } catch (e) {}
  return brainConvoDir;
}

function resolveCleanDiskPath(rawPath) {
  if (!rawPath) return '';
  let cleanPath = rawPath.replace(/^file:\/\/\/?/i, '').replace(/\//g, '\\');
  cleanPath = cleanPath.replace(/^\/([a-zA-Z]:)/, '$1');
  const homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir();

  if (cleanPath.startsWith('MEDIA_DIR:')) {
    const convoId = cleanPath.slice('MEDIA_DIR:'.length).trim();
    const userUploadedDir = path.join(homeDir, '.gemini', 'antigravity', 'brain', convoId, '.user_uploaded');
    if (fs.existsSync(userUploadedDir)) {
      cleanPath = userUploadedDir;
    } else {
      cleanPath = path.join(homeDir, '.gemini', 'antigravity', 'brain', convoId);
    }
  } else if (cleanPath.startsWith('MEDIA:')) {
    const parts = cleanPath.split(':');
    const convoId = parts[1];
    const filename = parts[2];
    const mediaPath = path.join(homeDir, '.gemini', 'antigravity', 'brain', convoId, '.user_uploaded', filename);
    if (fs.existsSync(mediaPath)) {
      cleanPath = mediaPath;
    } else {
      cleanPath = path.join(homeDir, '.gemini', 'antigravity', 'brain', convoId, '.user_uploaded');
    }
  } else if (cleanPath.startsWith('MEDIA_INDEX:')) {
    const parts = cleanPath.split(':');
    const convoId = parts[1];
    const idx = parseInt(parts[2], 10) || 0;
    const userUploadedDir = path.join(homeDir, '.gemini', 'antigravity', 'brain', convoId, '.user_uploaded');
    if (fs.existsSync(userUploadedDir)) {
      try {
        const files = fs.readdirSync(userUploadedDir)
          .filter(f => f.startsWith('media_'))
          .map(f => {
            const tsMatch = f.match(/media_(\d+)/i);
            const ts = tsMatch ? parseInt(tsMatch[1], 10) : 0;
            let mtime = 0;
            try { mtime = fs.statSync(path.join(userUploadedDir, f)).mtimeMs; } catch (e) {}
            return { name: f, time: ts || mtime };
          })
          .sort((a, b) => a.time - b.time);
        if (files.length > 0) {
          const chosen = files[idx] || files[files.length - 1];
          cleanPath = path.join(userUploadedDir, chosen.name);
        } else {
          cleanPath = userUploadedDir;
        }
      } catch (e) {
        cleanPath = userUploadedDir;
      }
    } else {
      cleanPath = path.join(homeDir, '.gemini', 'antigravity', 'brain', convoId);
    }
  } else if (cleanPath.startsWith('ARTIFACT:')) {
    const parts = cleanPath.split(':');
    const convoId = parts[1];
    const title = parts.slice(2).join(':').trim();
    cleanPath = resolveArtifactOnDisk(convoId, title);
  }

  return cleanPath;
}

function httpGetJson(url, timeoutMs = 600) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, res => {
      if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function readPortFromDevToolsFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n');
    const port = parseInt(lines[0].trim(), 10);
    return (!isNaN(port) && port > 0 && port <= 65535) ? port : null;
  } catch (e) {
    return null;
  }
}

function parseAntigravityProcessInfo(rawOutput) {
  const info = { time: Date.now(), running: false, port: null, userDataDir: null };
  const text = String(rawOutput || '').trim();
  if (!text) return info;
  try {
    const proc = JSON.parse(text);
    const procItem = Array.isArray(proc) ? proc[0] : proc;
    if (!procItem || !procItem.ProcessId) return info;
    info.running = true;
    const cmdLine = String(procItem.CommandLine || '');
    const portMatch = cmdLine.match(/--remote-debugging-port(?:=|\s+)(\d+)/i);
    if (portMatch) {
      const p = parseInt(portMatch[1], 10);
      if (!isNaN(p) && p > 0 && p <= 65535) info.port = p;
    }
    const dirMatch = cmdLine.match(/--user-data-dir=(?:"([^"]+)"|(\S+))/i);
    if (dirMatch) {
      info.userDataDir = (dirMatch[1] || dirMatch[2] || '').trim() || null;
    }
  } catch (e) {}
  return info;
}

let processInspectInFlight = null;
function inspectRunningAntigravityProcess(force = false) {
  const now = Date.now();
  if (!force && (now - cachedProcessCdpInfo.time < 8000)) {
    return Promise.resolve(cachedProcessCdpInfo);
  }
  if (processInspectInFlight) return processInspectInFlight;

  const psScript = `Get-CimInstance Win32_Process -Filter "Name='Antigravity.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -notmatch '--type=' } | Select-Object -First 1 ProcessId, CommandLine | ConvertTo-Json -Compress`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

  processInspectInFlight = new Promise((resolve) => {
    exec(`powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}`, { encoding: 'utf8', timeout: 4000 }, (err, stdout) => {
      processInspectInFlight = null;
      if (!err) {
        cachedProcessCdpInfo = parseAntigravityProcessInfo(stdout);
      } else {
        cachedProcessCdpInfo = { ...cachedProcessCdpInfo, time: Date.now() };
      }
      resolve(cachedProcessCdpInfo);
    });
  });
  return processInspectInFlight;
}

function getActivePortCandidates() {
  const candidates = [];
  const seen = new Set();
  const addCandidate = (port, source, verifyAntigravity) => {
    const p = parseInt(port, 10);
    if (isNaN(p) || p <= 0 || p > 65535 || seen.has(p)) return;
    seen.add(p);
    candidates.push({ port: p, source, verifyAntigravity: Boolean(verifyAntigravity) });
  };

  // 1. 默认 %APPDATA%\antigravity\DevToolsActivePort
  const defaultPort = readPortFromDevToolsFile(activePortFile);
  if (defaultPort) addCandidate(defaultPort, 'DevToolsActivePort', false);

  // 2. 运行中进程指定了自定义 --user-data-dir 时的 DevToolsActivePort
  if (cachedProcessCdpInfo.userDataDir) {
    const customPort = readPortFromDevToolsFile(path.join(cachedProcessCdpInfo.userDataDir, 'DevToolsActivePort'));
    if (customPort) addCandidate(customPort, 'ProcessUserDataDir', false);
  }

  // 3. 运行中进程命令行显式指定的端口
  if (cachedProcessCdpInfo.port) {
    addCandidate(cachedProcessCdpInfo.port, 'ProcessCommandLine', false);
  }

  // 4. 环境变量或配置中手动指定的 CDP_PORT（需校验 User-Agent 防误连）
  const envPort = parseInt(process.env.AGY_CDP_PORT || '', 10);
  if (!isNaN(envPort) && envPort > 0) addCandidate(envPort, 'Env:AGY_CDP_PORT', true);

  try {
    const cfg = getStoredConfig();
    const cfgPort = parseInt(cfg.CDP_PORT || '', 10);
    if (!isNaN(cfgPort) && cfgPort > 0) addCandidate(cfgPort, 'Config:CDP_PORT', true);
  } catch (e) {}

  // 5. 标准调试回退端口 9222（严格校验 User-Agent 包含 Antigravity）
  addCandidate(9222, 'Fallback:9222', true);

  return candidates;
}

async function isAntigravityCdpPort(port) {
  try {
    const ver = await httpGetJson(`http://127.0.0.1:${port}/json/version`, 500);
    const ua = String(ver?.['User-Agent'] || '').toLowerCase();
    return ua.includes('antigravity');
  } catch (e) {
    return false;
  }
}

async function connectAndAttach() {
  if (isShuttingDown || isConnecting) return;
  // 若现有 WebSocket 已连接至主聊天窗口且保持畅通，直接复用，完全免去读取磁盘文件和 HTTP 请求
  const wsOpenState = (typeof WebSocket !== 'undefined' && WebSocket.OPEN) ? WebSocket.OPEN : 1;
  if (currentWs && currentWs.readyState === wsOpenState && currentIsMainChat) {
    return;
  }

  const candidates = getActivePortCandidates();
  if (candidates.length === 0) return;

  isConnecting = true;
  try {
    let matchedPort = null;
    let pages = null;

    for (const cand of candidates) {
      try {
        if (cand.verifyAntigravity) {
          const isAgy = await isAntigravityCdpPort(cand.port);
          if (!isAgy) continue;
        }
        const list = await httpGetJson(`http://127.0.0.1:${cand.port}/json/list`, 600);
        if (Array.isArray(list)) {
          matchedPort = cand.port;
          pages = list;
          break;
        }
      } catch (e) {}
    }

    if (!matchedPort || !pages) {
      const procInfo = await inspectRunningAntigravityProcess();
      const now = Date.now();
      if (procInfo.running) {
        cdpStatusReason = 'missing_cdp_port';
        if (now - lastNoPortLogTime >= 60000) {
          lastNoPortLogTime = now;
          log('[CDP Diagnostic] Detected running Antigravity.exe without CDP port (DevToolsActivePort missing). Restart Antigravity via updated shortcut (--remote-debugging-port=0) to activate injection.');
        }
        if (now - lastShortcutAutoCheckTime >= 60000) {
          try {
            const cfg = getStoredConfig();
            if (cfg.ENABLE_MASTER !== false) {
              configureAntigravityShortcuts(true);
            } else {
              lastShortcutAutoCheckTime = now;
            }
          } catch (e) {
            lastShortcutAutoCheckTime = now;
          }
        }
      } else {
        cdpStatusReason = 'waiting_client';
      }
      isConnecting = false;
      return;
    }

    const port = matchedPort;

    // 过滤掉启动屏 (data:)、空白页 (about:)、调试器 (devtools:)、插件 iframe (plugin:) 及本地设置页 (:37210)
    const validPages = pages.filter(p => {
      if (p.type !== 'page' || !p.webSocketDebuggerUrl) return false;
      const u = String(p.url || '').trim().toLowerCase();
      if (!u || u.startsWith('data:') || u.startsWith('about:') || u.startsWith('devtools:') || u.startsWith('chrome-extension:') || u.startsWith('plugin:') || u.startsWith('blob:')) {
        return false;
      }
      if (u.includes(`:${SETTINGS_PORT}`)) return false;
      return true;
    });

    // 优先选择主窗口页面（包含 /c/、section=、project= 或标题含 Antigravity），其次选择本地客户端服务页
    const chatPage = validPages.find(p => p.url.includes('/c/') || p.url.includes('section=') || p.url.includes('project=') || (p.title && p.title.includes('Antigravity')));
    const localAppPage = validPages.find(p => /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(p.url));
    const page = chatPage || localAppPage || validPages[0];
    if (!page) {
      cdpStatusReason = 'page_not_ready';
      isConnecting = false;
      return;
    }

    // 若端口和当前页面目标均未变化且连接正常，则更新主窗口标记并保持现有连接
    if (port === lastPort && page.id === currentPageId && currentWs && currentWs.readyState === wsOpenState) {
      currentIsMainChat = Boolean(chatPage && page.id === chatPage.id);
      isConnecting = false;
      return;
    }

    log(`Detected client page [${page.id}] ${page.title || 'Untitled'} (${page.url})`);
    if (page === chatPage) {
      log(`Matched main chat window, attaching now.`);
    }

    lastPort = port;
    currentPageId = page.id;
    currentIsMainChat = Boolean(chatPage && page.id === chatPage.id);
    if (currentWs) {
      try { currentWs.close(); } catch (e) {}
    }

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    currentWs = ws;

    let connectionEstablishedTime = 0;
    const handledConsoleTokens = new Set();

    ws.onopen = () => {
      isConnecting = false;
      cdpStatusReason = 'connected';
      connectionEstablishedTime = Date.now();
      log(`CDP connected [port: ${port}], enabling Page & Runtime`);
      ws.send(JSON.stringify({ id: 1, method: 'Page.enable' }));
      ws.send(JSON.stringify({ id: 2, method: 'Runtime.enable' }));
      // 连上后立即无缝注入
      injectEnhancer(ws);
    };

    ws.onmessage = (msg) => {
      try {
        const data = JSON.parse(msg.data);
        if (data.method === 'Page.loadEventFired' || data.method === 'Runtime.executionContextsCleared' || data.method === 'Page.frameNavigated') {
          log(`Page reload / navigation detected (${data.method}), reinjecting...`);
          setTimeout(() => injectEnhancer(ws), 80);
        } else if (data.method === 'Runtime.consoleAPICalled') {
          const text = data.params?.args?.[0]?.value;
          if (typeof text === 'string' && text.startsWith('[AGY_PERSIST_SCROLL]')) {
            const jsonStr = text.slice('[AGY_PERSIST_SCROLL]'.length);
            log(`Persisting scroll positions to disk: ` + jsonStr);
            saveStoredScrollPositions(jsonStr);
          } else if (typeof text === 'string' && text.startsWith('[AGY_PERSIST_UNREAD]')) {
            const jsonStr = text.slice('[AGY_PERSIST_UNREAD]'.length);
            log(`Persisting unread states to disk: ` + jsonStr);
            saveStoredUnreadStates(jsonStr);
          } else if (typeof text === 'string' && text.startsWith('[AGY_OPEN_PATH]')) {
            let rawPath = text.slice('[AGY_OPEN_PATH]'.length).trim();
            const tokenMatch = rawPath.match(/^\[([0-9]+)_([a-zA-Z0-9]+)\](.*)/);
            if (!tokenMatch) {
              log(`[Legacy/Untokened Ignored] Ignored untokened openPath: ` + rawPath);
              return;
            }
            const tokenTime = parseInt(tokenMatch[1], 10);
            const token = tokenMatch[1] + '_' + tokenMatch[2];
            rawPath = tokenMatch[3].trim();

            if (tokenTime < connectionEstablishedTime - 500 || (Date.now() - tokenTime) > 5000) {
              log(`[Stale Token Ignored] Ignored stale openPath token: ` + token);
              return;
            }

            if (handledConsoleTokens.has(token)) {
              log(`[Duplicate Ignored] Ignored duplicate openPath token: ` + token);
              return;
            }
            handledConsoleTokens.add(token);
            if (handledConsoleTokens.size > 500) {
              const first = handledConsoleTokens.values().next().value;
              handledConsoleTokens.delete(first);
            }

            log(`Opening path with system default tool: ` + rawPath);
            try {
              let cleanPath = resolveCleanDiskPath(rawPath);
              if (/^[a-zA-Z]:/.test(cleanPath)) {
                if (fs.existsSync(cleanPath)) {
                  exec(`start "" "${cleanPath}"`);
                } else if (fs.existsSync(path.dirname(cleanPath))) {
                  exec(`start "" "${path.dirname(cleanPath)}"`);
                } else {
                  exec(`start "" "${cleanPath}"`);
                }
              }
            } catch (e) {
              log(`Failed to open path: ` + e.message);
            }
          } else if (typeof text === 'string' && text.startsWith('[AGY_REVEAL_PATH]')) {
            let rawPath = text.slice('[AGY_REVEAL_PATH]'.length).trim();
            // 防重放拦截 1：必须携带合法 actionToken [timestamp_random]，历史无 Token 旧日志一律彻底丢弃
            const tokenMatch = rawPath.match(/^\[([0-9]+)_([a-zA-Z0-9]+)\](.*)/);
            if (!tokenMatch) {
              log(`[Legacy/Untokened Ignored] Ignored untokened revealPath: ` + rawPath);
              return;
            }
            const tokenTime = parseInt(tokenMatch[1], 10);
            const token = tokenMatch[1] + '_' + tokenMatch[2];
            rawPath = tokenMatch[3].trim();

            // 防重放拦截 2：时间戳校验。早于当前连接建立时间，或距今超过 5 秒，视为历史缓存重放
            if (tokenTime < connectionEstablishedTime - 500 || (Date.now() - tokenTime) > 5000) {
              log(`[Stale Token Ignored] Ignored stale revealPath token: ` + token);
              return;
            }

            // 防重放拦截 3：校验唯一 actionToken 去重
            if (handledConsoleTokens.has(token)) {
              log(`[Duplicate Ignored] Ignored duplicate revealPath token: ` + token);
              return;
            }
            handledConsoleTokens.add(token);
            if (handledConsoleTokens.size > 500) {
              const first = handledConsoleTokens.values().next().value;
              handledConsoleTokens.delete(first);
            }

            log(`Revealing path in Explorer: ` + rawPath);
            try {
              let cleanPath = resolveCleanDiskPath(rawPath);
              if (/^[a-zA-Z]:/.test(cleanPath)) {
                if (fs.existsSync(cleanPath)) {
                  if (fs.statSync(cleanPath).isDirectory()) {
                    exec(`explorer.exe "${cleanPath}"`);
                  } else {
                    exec(`explorer.exe /select,"${cleanPath}"`);
                  }
                } else if (fs.existsSync(path.dirname(cleanPath))) {
                  exec(`explorer.exe "${path.dirname(cleanPath)}"`);
                } else {
                  exec(`explorer.exe "${cleanPath}"`);
                }
              }
            } catch (e) {
              log(`Failed to reveal path: ` + e.message);
            }
          } else if (typeof text === 'string' && text.startsWith('[AGY_COPY_IMAGE]')) {
            let rawPath = text.slice('[AGY_COPY_IMAGE]'.length).trim();
            // 防重放拦截 1：必须携带合法 actionToken [timestamp_random]，历史无 Token 旧日志一律彻底丢弃
            const tokenMatch = rawPath.match(/^\[([0-9]+)_([a-zA-Z0-9]+)\](.*)/);
            if (!tokenMatch) {
              log(`[Legacy/Untokened Ignored] Ignored untokened copyImage: ` + rawPath);
              return;
            }
            const tokenTime = parseInt(tokenMatch[1], 10);
            const token = tokenMatch[1] + '_' + tokenMatch[2];
            rawPath = tokenMatch[3].trim();

            // 防重放拦截 2：时间戳校验
            if (tokenTime < connectionEstablishedTime - 500 || (Date.now() - tokenTime) > 5000) {
              log(`[Stale Token Ignored] Ignored stale copyImage token: ` + token);
              return;
            }

            // 防重放拦截 3：校验唯一 actionToken 去重
            if (handledConsoleTokens.has(token)) {
              log(`[Duplicate Ignored] Ignored duplicate copyImage token: ` + token);
              return;
            }
            handledConsoleTokens.add(token);
            if (handledConsoleTokens.size > 500) {
              const first = handledConsoleTokens.values().next().value;
              handledConsoleTokens.delete(first);
            }

            log(`Requested copy image: ` + rawPath);
            try {
              let cleanPath = resolveCleanDiskPath(rawPath);
              if (fs.existsSync(cleanPath) && !fs.statSync(cleanPath).isDirectory()) {
                const escaped = cleanPath.replace(/'/g, "''");
                const psCmd = `& { Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; [System.Windows.Forms.Clipboard]::SetImage([System.Drawing.Image]::FromFile('${escaped}')) }`;
                exec(`powershell -Sta -NoProfile -Command "${psCmd}"`, (err) => {
                  if (err) log('Failed to copy image to clipboard: ' + err.message);
                  else log('Image copied to clipboard successfully: ' + cleanPath);
                });
              }
            } catch (e) {
              log(`Failed to copy image: ` + e.message);
            }
          } else if (typeof text === 'string' && text.startsWith('[AGY_OPEN_SETTINGS]')) {
            let rawMsg = text.slice('[AGY_OPEN_SETTINGS]'.length).trim();
            const tokenMatch = rawMsg.match(/^\[([0-9]+)_([a-zA-Z0-9]+)\](.*)/);
            let shouldOpen = false;
            if (tokenMatch) {
              const tokenTime = parseInt(tokenMatch[1], 10);
              const token = tokenMatch[1] + '_' + tokenMatch[2];
              if (tokenTime >= connectionEstablishedTime - 3000 && Math.abs(Date.now() - tokenTime) <= 15000) {
                if (!handledConsoleTokens.has(token)) {
                  handledConsoleTokens.add(token);
                  if (handledConsoleTokens.size > 500) {
                    const first = handledConsoleTokens.values().next().value;
                    handledConsoleTokens.delete(first);
                  }
                  shouldOpen = true;
                }
              }
            } else {
              shouldOpen = true;
            }
            if (shouldOpen) {
              const rootDir = path.resolve(__dirname, '..');
              const settingsExe = path.join(rootDir, 'settings.exe');
              if (fs.existsSync(settingsExe)) {
                log(`[Open Settings] Launching settings application: ${settingsExe}`);
                exec(`start "" "${settingsExe}"`);
              } else {
                log(`[Open Settings] Launching settings dashboard: ${settingsHtmlFile}`);
                exec(`start "" "${settingsHtmlFile}"`);
              }
            }
          }
        } else if (data.id === 77777) {
          if (isShuttingDown) return;
          // 心跳探测返回：如果探测出错或异常，切勿当成未就绪而乱注
          if (data.error || data.result?.exceptionDetails) return;
          const isLoaded = data.result?.result?.value === true;
          if (!isLoaded) {
            log(`[Health Check] Enhancer not ready, injecting now`);
            lastHeartbeatInjectTime = Date.now();
            injectEnhancer(ws);
          }
        }
      } catch (e) {}
    };

    ws.onclose = () => {
      currentWs = null;
      currentPageId = null;
      currentIsMainChat = false;
      isConnecting = false;
      cdpStatusReason = 'waiting_client';
      if (isShuttingDown) return;
      log(`CDP disconnected, reconnecting...`);
      setTimeout(connectAndAttach, 100);
    };

    ws.onerror = (err) => {
      log(`CDP connection error:`, err?.message || err);
      isConnecting = false;
    };
  } catch (err) {
    isConnecting = false;
  }
}

// 主动巡检心跳：毫秒级响应初次加载与登录跳转，已加载状态下保持静默
function checkPageReadiness() {
  if (isShuttingDown) return;
  if (!currentWs || currentWs.readyState !== WebSocket.OPEN) return;
  if (Date.now() - lastHeartbeatInjectTime < 4000) return;

  try {
    currentWs.send(JSON.stringify({
      id: 77777,
      method: 'Runtime.evaluate',
      params: {
        expression: `Boolean(window.__AGY_ENHANCER_LOADED__)`,
        returnByValue: true
      }
    }));
  } catch (e) {}
}

let cachedBranchInfo = null;
let lastBranchInfoCheck = 0;

function getCurrentBranchInfo() {
  const now = Date.now();
  if (cachedBranchInfo && (now - lastBranchInfoCheck < 15000)) {
    return cachedBranchInfo;
  }
  lastBranchInfoCheck = now;

  let branch = '';
  // 1. 优先通过轻量级文件直接读取，避免高频拉起同步阻塞的 git.exe 子进程
  try {
    let gitDir = path.resolve(__dirname, '../.git');
    if (fs.existsSync(gitDir) && fs.statSync(gitDir).isFile()) {
      const content = fs.readFileSync(gitDir, 'utf8').trim();
      const match = content.match(/gitdir:\s*(.*)/);
      if (match) gitDir = match[1].trim();
    }
    const headFile = path.join(gitDir, 'HEAD');
    if (fs.existsSync(headFile)) {
      const headContent = fs.readFileSync(headFile, 'utf8').trim();
      const refMatch = headContent.match(/ref:\s*refs\/heads\/(.*)/);
      if (refMatch) branch = refMatch[1].trim();
    }
  } catch (e) {}

  // 2. 文件读取失败时才降级使用 git 命令
  if (!branch) {
    try {
      branch = execSync('git rev-parse --abbrev-ref HEAD', {
        cwd: __dirname,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 600
      }).trim();
    } catch (e2) {}
  }

  // 只要不是主干（master 或 main），一律视为分支并添加（分支）标签
  const isMain = branch === 'master' || branch === 'main';
  const tag = isMain ? '' : ' (branch)';
  cachedBranchInfo = { branch, isMain, tag };
  return cachedBranchInfo;
}

function injectEnhancer(ws) {
  if (isShuttingDown) return;
  const targetWs = ws || currentWs;
  const wsOpen = (typeof WebSocket !== 'undefined' && WebSocket.OPEN) ? WebSocket.OPEN : 1;
  if (!targetWs || targetWs.readyState !== wsOpen) return;
  try {
    if (!fs.existsSync(enhancerFile)) {
      log('[Error] Enhancer source file not found:', enhancerFile);
      return;
    }
    const { branch, tag } = getCurrentBranchInfo();
    const storedPositions = getStoredScrollPositions();
    const storedUnreadStates = getStoredUnreadStates();
    const positionCount = Object.keys(storedPositions).length;
    const unreadCount = Object.keys(storedUnreadStates).length;
    const config = getStoredConfig();
    log(`>>> Injecting enhancer script (branch: ${branch || 'master'}, scroll memory: ${positionCount}, unread: ${unreadCount}, master: ${config.ENABLE_MASTER !== false})`);
    const prefix = `window.__AGY_BRANCH_TAG__ = ${JSON.stringify(tag)};\nwindow.__AGY_BRANCH_NAME__ = ${JSON.stringify(branch)};\nwindow.__AGY_HOME_DIR__ = ${JSON.stringify(os.homedir())};\nwindow.__AGY_CONFIG__ = ${JSON.stringify(config)};\nwindow.__AGY_STORED_SCROLL_POSITIONS__ = ${JSON.stringify(storedPositions)};\nwindow.__AGY_STORED_UNREAD_STATES__ = ${JSON.stringify(storedUnreadStates)};\nwindow.__AGY_SETTINGS_FILE__ = ${JSON.stringify(settingsHtmlFile)};\n`;
    const code = prefix + fs.readFileSync(enhancerFile, 'utf8');
    targetWs.send(JSON.stringify({
      id: Math.floor(Math.random() * 100000),
      method: 'Runtime.evaluate',
      params: { expression: code, returnByValue: true }
    }));
    log(`<<< Enhancer script injected successfully!`);
  } catch (e) {
    log('[Exception] injectEnhancer error:', e?.message || e);
  }
}

function cleanupEnhancer(ws) {
  const targetWs = ws || currentWs;
  const wsOpen = (typeof WebSocket !== 'undefined' && WebSocket.OPEN) ? WebSocket.OPEN : 1;
  if (!targetWs || targetWs.readyState !== wsOpen) return;
  try {
    const code = `(() => {
      try { if (typeof window.__AGY_ENHANCER_CLEANUP__ === 'function') window.__AGY_ENHANCER_CLEANUP__(); } catch (e) {}
      document.getElementById('agy-enhancer-toast')?.remove();
      document.getElementById('agy-page-nav-group')?.remove();
      document.getElementById('agy-scroll-bottom-btn')?.remove();
      document.getElementById('agy-archive-header-btn')?.remove();
      document.getElementById('agy-archive-panel')?.remove();
      document.getElementById('agy-project-options-dropdown')?.remove();
      document.getElementById('agy-convo-options-dropdown')?.remove();
      document.getElementById('agy-universal-context-menu')?.remove();
      document.getElementById('agy-enhancer-styles')?.remove();
      document.getElementById('agy-quote-interceptor-styles')?.remove();
      document.getElementById('agy-context-menu-styles')?.remove();
      document.getElementById('agy-block-bottom-btn-styles')?.remove();
      document.getElementById('agy-pinned-styles')?.remove();
      document.getElementById('agy-pip-dock')?.remove();
      document.getElementById('agy-pip-modal')?.remove();
      document.getElementById('agy-pinned-nav-indicator')?.remove();
      document.getElementById('agy-confirm-modal-overlay')?.remove();
      document.querySelectorAll('.agy-unread-dot-badge, .agy-pin-btn, .agy-user-pin-btn, .agy-ai-pin-btn, .agy-native-enhanced').forEach(el => el.remove());
      window.__AGY_ENHANCER_LOADED__ = false;
    })()`;
    targetWs.send(JSON.stringify({
      id: 99999,
      method: 'Runtime.evaluate',
      params: { expression: code, returnByValue: true }
    }));
    log('[Shutdown] Dispatched comprehensive UI cleanup to active window.');
  } catch (e) {
    log('[Shutdown Cleanup Error]', e?.message || e);
  }
}

// 平衡轮询：未连接时每 1200ms 检测一次连接状态，每 3500ms 主动探测页面就绪状态
connectInterval = setInterval(connectAndAttach, 1200);
heartbeatInterval = setInterval(checkPageReadiness, 3500);
connectAndAttach();

// 监听源码变动：目录级 watch + 文件名严格匹配 + 单通道防抖（兼容编辑器原子保存替换）
let watchDebounceTimer = null;
try {
  const enhancerDir = path.dirname(enhancerFile);
  const enhancerBaseName = path.basename(enhancerFile).toLowerCase();
  if (fs.existsSync(enhancerDir)) {
    fs.watch(enhancerDir, (_eventType, filename) => {
      if (isShuttingDown || !currentWs) return;
      if (!filename || String(filename).toLowerCase() !== enhancerBaseName) return;
      if (watchDebounceTimer) clearTimeout(watchDebounceTimer);
      watchDebounceTimer = setTimeout(() => {
        watchDebounceTimer = null;
        if (!isShuttingDown && currentWs) injectEnhancer(currentWs);
      }, 100);
    });
  }
} catch (e) {}

// 监听配置文件变动：用户保存设置后，自动热重载最新配置到窗口
let configDebounceTimer = null;
function scheduleConfigReload(reason) {
  if (isShuttingDown || !currentWs) return;
  if (configDebounceTimer) clearTimeout(configDebounceTimer);
  configDebounceTimer = setTimeout(() => {
    configDebounceTimer = null;
    if (!isShuttingDown && currentWs) {
      log(reason);
      injectEnhancer(currentWs);
    }
  }, 150);
}

function setupConfigFileWatcher(targetFile) {
  try {
    const dir = path.dirname(targetFile);
    const baseName = path.basename(targetFile).toLowerCase();
    if (!fs.existsSync(dir)) return;
    fs.watch(dir, (_eventType, filename) => {
      if (isShuttingDown) return;
      if (!filename || String(filename).toLowerCase() !== baseName) return;
      if (Date.now() < suppressConfigWatchUntil) return;
      scheduleConfigReload('[Config Watcher] Configuration updated on disk, reinjecting enhancer...');
    });
  } catch (e) {}
}
setupConfigFileWatcher(configFile);
setupConfigFileWatcher(localConfigFile);

// ==================== 工作树与分支管理底层服务 (Worktree & Branch Management) ====================

function uriToLocalPath(uri) {
  if (!uri) return '';
  let clean = String(uri).trim();
  clean = clean.replace(/^file:\/\/\/?/i, '');
  try {
    clean = decodeURIComponent(clean);
  } catch (e) {}
  clean = clean.replace(/\//g, '\\');
  // 兼容 /e:/... 或 e:/... 或 \e:\... 格式
  clean = clean.replace(/^[\\\/]+([a-zA-Z]:)/, '$1');
  return path.normalize(clean);
}

function findProjectConfigFiles(projectId, projectName, branchName, folderUri) {
  const homeDir = os.homedir();
  const projectsDir = path.join(homeDir, '.gemini', 'config', 'projects');
  const matched = [];
  if (!fs.existsSync(projectsDir)) return matched;

  try {
    const files = fs.readdirSync(projectsDir).filter(f => f.endsWith('.json'));
    for (const f of files) {
      const fullPath = path.join(projectsDir, f);
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const data = JSON.parse(raw);
        let match = false;

        // 1. 显式 ID 或 Name 匹配
        if (projectId && (data.id === projectId || f.startsWith(projectId))) match = true;
        if (projectName && (data.name === projectName || data.id === projectName)) match = true;

        // 2. 深度环境/分支名匹配 (核心：跨项目精确发现)
        if (!match && branchName && data.environments?.environments) {
          const hasEnv = data.environments.environments.some(e => e.name === branchName || e.id === branchName);
          if (hasEnv) match = true;
        }

        // 3. folderUri 路径匹配
        if (!match && folderUri) {
          const normUri = String(folderUri).toLowerCase();
          if (data.environments?.environments) {
            const hasEnvUri = data.environments.environments.some(e => {
              return e.resources?.resources?.some(r => r.folderUri && String(r.folderUri).toLowerCase() === normUri);
            });
            if (hasEnvUri) match = true;
          }
          if (Array.isArray(data.workspaces)) {
            const hasWsUri = data.workspaces.some(w => String(w).toLowerCase() === normUri);
            if (hasWsUri) match = true;
          }
        }

        if (match || (!projectId && !projectName && !branchName && !folderUri)) {
          matched.push({ file: fullPath, data });
        }
      } catch (e) {}
    }
  } catch (e) {}
  return matched;
}

function sendToastNotification(message) {
  const wsOpen = (typeof WebSocket !== 'undefined' && WebSocket.OPEN) ? WebSocket.OPEN : 1;
  if (!currentWs || currentWs.readyState !== wsOpen) return;
  const safeMsg = JSON.stringify(String(message || ''));
  try {
    currentWs.send(JSON.stringify({
      id: 88888,
      method: 'Runtime.evaluate',
      params: {
        expression: `(() => {
          if (typeof window.__AGY_SHOW_NOTIFICATION__ === 'function') {
            window.__AGY_SHOW_NOTIFICATION__(${safeMsg});
          } else if (typeof showNotification === 'function') {
            showNotification(${safeMsg});
          }
        })()`,
        returnByValue: true
      }
    }));
  } catch (e) {
    log('[Toast Error] Failed to send toast notification via CDP:', e.message);
  }
}

function checkWorktreeStatus(options) {
  const { projectId, projectName, branchName, branchNames, scope = 'current', folderUri, projectRootPath } = options || {};
  log(`[Worktree Status] Checking status: scope="${scope}", branch="${branchName}", project="${projectName || projectId}"`);

  // 1. 寻找主仓库根目录
  const projectRoots = new Set();
  if (projectRootPath) {
    const p = uriToLocalPath(projectRootPath);
    if (p && fs.existsSync(p)) projectRoots.add(p);
  }

  const projectConfigs = findProjectConfigFiles(projectId, projectName, branchName, folderUri);
  for (const { data } of projectConfigs) {
    if (data.projectResources?.resources) {
      for (const res of data.projectResources.resources) {
        if (res.gitFolder?.folderUri) {
          const p = uriToLocalPath(res.gitFolder.folderUri);
          if (p && fs.existsSync(p)) projectRoots.add(p);
        }
      }
    }
    if (Array.isArray(data.workspaces)) {
      for (const ws of data.workspaces) {
        const p = uriToLocalPath(ws);
        if (p && fs.existsSync(p)) projectRoots.add(p);
      }
    }
  }

  if (folderUri) {
    const p = uriToLocalPath(folderUri);
    if (p && fs.existsSync(p)) {
      const gf = path.join(p, '.git');
      if (fs.existsSync(gf)) {
        try {
          const content = fs.readFileSync(gf, 'utf8');
          const m = content.match(/gitdir:\s*(.*)/i);
          if (m) {
            let gd = m[1].trim();
            const idx = gd.toLowerCase().indexOf('/.git/worktrees') !== -1 ? gd.toLowerCase().indexOf('/.git/worktrees') : gd.toLowerCase().indexOf('\\.git\\worktrees');
            if (idx !== -1) {
              const root = uriToLocalPath(gd.slice(0, idx));
              if (root && fs.existsSync(root)) projectRoots.add(root);
            }
          }
        } catch (e) {}
      }
    }
  }

  const globalWtDir = path.join(os.homedir(), '.gemini', 'antigravity', 'worktrees');
  if (projectName && fs.existsSync(path.join(globalWtDir, projectName))) {
    try {
      const subDirs = fs.readdirSync(path.join(globalWtDir, projectName));
      for (const sd of subDirs) {
        const gf = path.join(globalWtDir, projectName, sd, '.git');
        if (fs.existsSync(gf)) {
          const content = fs.readFileSync(gf, 'utf8');
          const m = content.match(/gitdir:\s*(.*)/i);
          if (m) {
            let gd = m[1].trim();
            const idx = gd.toLowerCase().indexOf('/.git/worktrees') !== -1 ? gd.toLowerCase().indexOf('/.git/worktrees') : gd.toLowerCase().indexOf('\\.git\\worktrees');
            if (idx !== -1) {
              const root = uriToLocalPath(gd.slice(0, idx));
              if (root && fs.existsSync(root)) projectRoots.add(root);
            }
          }
        }
      }
    } catch (e) {}
  }

  const mainRoot = projectRoots.size > 0 ? Array.from(projectRoots)[0] : '';

  // 2. 确定主干分支名称
  let mainBranch = 'main';
  if (mainRoot) {
    try {
      const remHead = execSync('git symbolic-ref --short refs/remotes/origin/HEAD', {
        cwd: mainRoot,
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 2000
      }).toString().trim();
      if (remHead) {
        mainBranch = remHead.replace(/^origin\//, '');
      }
    } catch (e) {
      try {
        const branches = execSync('git branch --list', { cwd: mainRoot, stdio: ['pipe', 'pipe', 'ignore'], timeout: 2000 }).toString();
        if (branches.includes('main')) mainBranch = 'main';
        else if (branches.includes('master')) mainBranch = 'master';
      } catch (e2) {}
    }
  }

  const isProtectedBranch = (name) => {
    const lower = String(name || '').trim().toLowerCase();
    return ['main', 'master', 'trunk', 'default'].includes(lower) || lower === mainBranch.toLowerCase();
  };

  // 3. 收集所有分支及其工作树路径
  const branchMap = new Map();

  if (mainRoot) {
    try {
      const wtOutput = execSync('git worktree list --porcelain', { cwd: mainRoot, stdio: ['pipe', 'pipe', 'ignore'], timeout: 3000 }).toString();
      const entries = wtOutput.split('\n\n');
      for (const entry of entries) {
        const lines = entry.split('\n');
        let wtPath = '';
        let wtBranch = '';
        for (const line of lines) {
          if (line.startsWith('worktree ')) wtPath = line.replace('worktree ', '').trim();
          if (line.startsWith('branch refs/heads/')) wtBranch = line.replace('branch refs/heads/', '').trim();
        }
        if (wtBranch && wtPath) {
          branchMap.set(wtBranch, { branchName: wtBranch, folderPath: wtPath });
        }
      }
    } catch (e) {}
  }

  if (projectName && fs.existsSync(path.join(globalWtDir, projectName))) {
    try {
      const dirs = fs.readdirSync(path.join(globalWtDir, projectName));
      for (const d of dirs) {
        if (!branchMap.has(d)) {
          branchMap.set(d, { branchName: d, folderPath: path.join(globalWtDir, projectName, d) });
        }
      }
    } catch (e) {}
  }

  if (mainRoot) {
    try {
      const bOutput = execSync('git branch --list --format="%(refname:short)"', { cwd: mainRoot, stdio: ['pipe', 'pipe', 'ignore'], timeout: 2000 }).toString();
      const bList = bOutput.split('\n').map(b => b.trim()).filter(Boolean);
      for (const b of bList) {
        if (!branchMap.has(b)) {
          branchMap.set(b, { branchName: b, folderPath: '' });
        }
      }
    } catch (e) {}
  }

  // 4. 根据范围计算目标待查分支列表
  let targetBranchList = [];
  if (Array.isArray(branchNames) && branchNames.length > 0) {
    targetBranchList = branchNames.filter(b => !isProtectedBranch(b));
  } else if (scope === 'current') {
    if (branchName && !isProtectedBranch(branchName)) {
      targetBranchList = [branchName];
    }
  } else if (scope === 'others') {
    const cur = String(branchName || '').trim().toLowerCase();
    for (const [b] of branchMap.entries()) {
      if (!isProtectedBranch(b) && b.toLowerCase() !== cur) {
        targetBranchList.push(b);
      }
    }
  } else if (scope === 'all') {
    for (const [b] of branchMap.entries()) {
      if (!isProtectedBranch(b)) {
        targetBranchList.push(b);
      }
    }
  }

  // 5. 对每个分支检测未提交修改和未合并提交
  const branchesResult = [];
  for (const b of targetBranchList) {
    const item = branchMap.get(b) || { branchName: b, folderPath: '' };
    let folderPath = item.folderPath;
    if (!folderPath && projectName) {
      const cand = path.join(globalWtDir, projectName, b);
      if (fs.existsSync(cand)) folderPath = cand;
    }

    let hasUncommitted = false;
    let uncommittedCount = 0;
    let uncommittedFiles = [];

    if (folderPath && fs.existsSync(folderPath)) {
      try {
        const st = execSync('git status --porcelain', {
          cwd: folderPath,
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 3000
        }).toString();
        const lines = st.split('\n').map(l => l.trim()).filter(Boolean);
        if (lines.length > 0) {
          hasUncommitted = true;
          uncommittedCount = lines.length;
          uncommittedFiles = lines.slice(0, 8);
        }
      } catch (e) {}
    }

    let hasUnmerged = false;
    let unmergedCount = 0;
    let unmergedCommits = [];
    if (mainRoot) {
      try {
        const logOut = execSync(`git log "${mainBranch}..${b}" --oneline -n 10`, {
          cwd: mainRoot,
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 3000
        }).toString();
        const commits = logOut.split('\n').map(l => l.trim()).filter(Boolean);
        if (commits.length > 0) {
          hasUnmerged = true;
          unmergedCount = commits.length;
          unmergedCommits = commits.slice(0, 5);
        }
      } catch (e) {}
    }

    branchesResult.push({
      branchName: b,
      folderPath,
      hasUncommitted,
      uncommittedCount,
      uncommittedFiles,
      hasUnmerged,
      unmergedCount,
      unmergedCommits
    });
  }

  return {
    success: true,
    projectRoot: mainRoot,
    mainBranch,
    branches: branchesResult,
    hasAnyUncommitted: branchesResult.some(b => b.hasUncommitted),
    hasAnyUnmerged: branchesResult.some(b => b.hasUnmerged)
  };
}

function executePurgeWorktree(options) {
  const { projectId, projectName, branchName, branchNames, folderUri, projectRootPath, force } = options || {};

  // 支持批量删除多个分支
  if (Array.isArray(branchNames) && branchNames.length > 0) {
    log(`[Worktree Purge] Initiating batch purge for ${branchNames.length} branches: ${JSON.stringify(branchNames)}`);
    const results = [];
    for (const b of branchNames) {
      const res = executePurgeWorktree({
        ...options,
        branchName: b,
        branchNames: undefined,
        folderUri: undefined
      });
      results.push({ branch: b, result: res });
    }
    const successCount = results.filter(r => r.result?.success).length;
    return {
      success: true,
      message: `Batch purge completed: ${successCount}/${branchNames.length} branches removed`,
      results
    };
  }

  log(`[Worktree Purge] Initiating purge: branch="${branchName}", folder="${folderUri}", project="${projectName || projectId}"`);

  // 1. 安全防呆校验：严禁删除 main / master / default 等主干分支
  const safeBranch = String(branchName || '').trim();
  const lowerBranch = safeBranch.toLowerCase();
  if (lowerBranch === 'main' || lowerBranch === 'master' || lowerBranch === 'trunk' || lowerBranch === 'default') {
    return {
      success: false,
      error: `Security protection: Cannot delete main branch "${safeBranch}"`
    };
  }

  const details = {
    diskCleaned: false,
    diskPaths: [],
    gitPruned: false,
    branchDeleted: false,
    registryUpdated: false,
    cleanedProjects: []
  };

  // 2. 跨全库扫描匹配的项目配置
  const projectConfigs = findProjectConfigFiles(projectId, projectName, safeBranch, folderUri);

  // 3. 收集所有目标工作树物理路径 (包括可能的多个路径或全局 worktrees 目录下的文件夹)
  const targetPaths = new Set();
  if (folderUri) {
    const p = uriToLocalPath(folderUri);
    if (p) targetPaths.add(p);
  }

  // 3.1 从匹配的项目配置中的 environments 提取
  for (const { data } of projectConfigs) {
    const envs = data.environments?.environments || [];
    for (const env of envs) {
      if (!safeBranch || env.name === safeBranch || env.id === safeBranch) {
        if (env.resources?.resources) {
          for (const r of env.resources.resources) {
            if (r.folderUri) {
              const p = uriToLocalPath(r.folderUri);
              if (p) targetPaths.add(p);
            }
          }
        }
      }
    }
  }

  // 3.2 扫描全局 ~/.gemini/antigravity/worktrees/ 下的所有项目子目录
  if (safeBranch) {
    const globalWtDir = path.join(os.homedir(), '.gemini', 'antigravity', 'worktrees');
    if (fs.existsSync(globalWtDir)) {
      try {
        const projDirs = fs.readdirSync(globalWtDir);
        for (const pd of projDirs) {
          const cand = path.join(globalWtDir, pd, safeBranch);
          if (fs.existsSync(cand)) {
            targetPaths.add(cand);
          }
        }
      } catch (e) {}
    }
  }

  // 4. 收集所有相关的 Git 主仓库根目录
  const projectRoots = new Set();
  if (projectRootPath) {
    const p = uriToLocalPath(projectRootPath);
    if (p && fs.existsSync(p)) projectRoots.add(p);
  }

  for (const { data } of projectConfigs) {
    if (data.projectResources?.resources) {
      for (const res of data.projectResources.resources) {
        if (res.gitFolder?.folderUri) {
          const p = uriToLocalPath(res.gitFolder.folderUri);
          if (p && fs.existsSync(p)) projectRoots.add(p);
        }
      }
    }
    if (Array.isArray(data.workspaces)) {
      for (const ws of data.workspaces) {
        const p = uriToLocalPath(ws);
        if (p && fs.existsSync(p)) projectRoots.add(p);
      }
    }
  }

  // 4.1 从每一个 targetPath 中的 .git 文件解析主仓库路径 (极其精准可靠)
  for (const tp of targetPaths) {
    const gitFilePath = path.join(tp, '.git');
    if (fs.existsSync(gitFilePath)) {
      try {
        const stat = fs.statSync(gitFilePath);
        if (stat.isFile()) {
          const content = fs.readFileSync(gitFilePath, 'utf8');
          const m = content.match(/gitdir:\s*(.*)/i);
          if (m) {
            let gd = m[1].trim();
            const idx = gd.toLowerCase().indexOf('/.git/worktrees') !== -1 ? gd.toLowerCase().indexOf('/.git/worktrees') : gd.toLowerCase().indexOf('\\.git\\worktrees');
            if (idx !== -1) {
              const mainRoot = gd.slice(0, idx);
              const normMain = uriToLocalPath(mainRoot);
              if (normMain && fs.existsSync(normMain)) {
                projectRoots.add(normMain);
              }
            }
          }
        }
      } catch (e) {}
    }
  }

  // 4.2 如果仍然没有找到主仓库，且有 safeBranch，遍历所有 projectConfigs 查找包含该分支的 git 仓库
  if (projectRoots.size === 0 && safeBranch) {
    const allConfigs = findProjectConfigFiles();
    for (const { data } of allConfigs) {
      if (data.projectResources?.resources) {
        for (const res of data.projectResources.resources) {
          if (res.gitFolder?.folderUri) {
            const p = uriToLocalPath(res.gitFolder.folderUri);
            if (p && fs.existsSync(p)) {
              try {
                execSync(`git rev-parse --verify "refs/heads/${safeBranch}"`, {
                  cwd: p,
                  stdio: ['pipe', 'pipe', 'ignore'],
                  timeout: 2000
                });
                projectRoots.add(p);
              } catch (e) {}
            }
          }
        }
      }
    }
  }

  // 5. 执行物理磁盘删除 (Disk Cleanup)
  for (const tp of targetPaths) {
    if (fs.existsSync(tp)) {
      const normTarget = path.resolve(tp).toLowerCase();
      const isRoot = normTarget === path.resolve('C:\\').toLowerCase() || normTarget.length <= 3;
      let isMainRepo = false;
      for (const pr of projectRoots) {
        if (normTarget === path.resolve(pr).toLowerCase()) {
          isMainRepo = true;
          break;
        }
      }

      if (isRoot || isMainRepo) {
        log(`[Worktree Purge] Skipped deleting root or main repo path: ${tp}`);
        continue;
      }

      try {
        log(`[Worktree Purge] Removing physical directory: ${tp}`);
        fs.rmSync(tp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        if (!fs.existsSync(tp)) {
          details.diskCleaned = true;
          details.diskPaths.push(tp);
        }
      } catch (diskErr) {
        log(`[Worktree Purge] fs.rmSync failed, attempting powershell fallback:`, diskErr.message);
        try {
          const psEscaped = tp.replace(/'/g, "''");
          execSync(`powershell -NoProfile -ExecutionPolicy Bypass -Command "Remove-Item -LiteralPath '${psEscaped}' -Recurse -Force"`, { timeout: 8000 });
          if (!fs.existsSync(tp)) {
            details.diskCleaned = true;
            details.diskPaths.push(tp);
          }
        } catch (psErr) {
          log(`[Worktree Purge] PowerShell remove failed:`, psErr.message);
        }
      }
    }
  }

  // 6. 执行 Git 工作树与分支彻底清理 (Git Cleanup)
  for (const root of projectRoots) {
    for (const tp of targetPaths) {
      try {
        const targetEscaped = tp.replace(/\\/g, '/');
        execSync(`git worktree remove --force "${targetEscaped}"`, {
          cwd: root,
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 5000
        });
      } catch (e) {}
    }

    try {
      execSync('git worktree prune', {
        cwd: root,
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: 5000
      });
      details.gitPruned = true;
    } catch (e) {
      log(`[Worktree Purge] git worktree prune error:`, e.message);
    }

    if (safeBranch && safeBranch !== 'main' && safeBranch !== 'master') {
      try {
        execSync(`git branch -D "${safeBranch}"`, {
          cwd: root,
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 5000
        });
        details.branchDeleted = true;
        log(`[Worktree Purge] Deleted git branch "${safeBranch}" in repo "${root}"`);
      } catch (e) {}
    }
  }

  // 7. 软件缓存与项目注册表清理 (Registry & Cache Cleanup)
  const allConfigsToClean = findProjectConfigFiles(null, null, safeBranch, folderUri);
  for (const { file, data } of allConfigsToClean) {
    let modified = false;
    if (data.environments && Array.isArray(data.environments.environments)) {
      const initialLen = data.environments.environments.length;
      data.environments.environments = data.environments.environments.filter(env => {
        if (safeBranch && (env.name === safeBranch || env.id === safeBranch)) return false;
        if (env.resources?.resources) {
          const hasTarget = env.resources.resources.some(r => {
            if (!r.folderUri) return false;
            const p = uriToLocalPath(r.folderUri).toLowerCase();
            return Array.from(targetPaths).some(tp => tp.toLowerCase() === p);
          });
          if (hasTarget) return false;
        }
        return true;
      });
      if (data.environments.environments.length !== initialLen) {
        modified = true;
      }
    }

    if (Array.isArray(data.workspaces)) {
      const initialLen = data.workspaces.length;
      data.workspaces = data.workspaces.filter(wsUri => {
        const p = uriToLocalPath(wsUri).toLowerCase();
        return !Array.from(targetPaths).some(tp => tp.toLowerCase() === p);
      });
      if (data.workspaces.length !== initialLen) {
        modified = true;
      }
    }

    if (modified) {
      try {
        fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
        details.cleanedProjects.push(file);
        details.registryUpdated = true;
        log(`[Worktree Purge] Cleaned project registry file: ${file}`);
      } catch (e) {
        log(`[Worktree Purge] Failed to save project registry file:`, e.message);
      }
    }
  }

  return {
    success: true,
    message: `Worktree and branch "${safeBranch || folderUri}" completely deleted`,
    details
  };
}

function executePruneInvalidWorktrees(options) {
  const { projectId, projectName } = options || {};
  log(`[Prune Invalid] Scanning for ghost worktree records (project: ${projectName || projectId || 'ALL'})...`);

  const projectConfigs = findProjectConfigFiles(projectId, projectName);
  let totalPruned = 0;
  const prunedList = [];

  for (const { file, data } of projectConfigs) {
    let modified = false;
    let projectRoot = '';
    if (data.projectResources?.resources) {
      for (const res of data.projectResources.resources) {
        if (res.gitFolder?.folderUri) {
          projectRoot = uriToLocalPath(res.gitFolder.folderUri);
          break;
        }
      }
    }

    if (data.environments && Array.isArray(data.environments.environments)) {
      const validEnvironments = [];
      for (const env of data.environments.environments) {
        let exists = false;
        let envPath = '';
        if (env.resources?.resources) {
          for (const r of env.resources.resources) {
            if (r.folderUri) {
              envPath = uriToLocalPath(r.folderUri);
              if (envPath && fs.existsSync(envPath)) {
                exists = true;
                break;
              }
            }
          }
        }
        if (exists) {
          validEnvironments.push(env);
        } else {
          totalPruned++;
          prunedList.push({
            name: env.name || env.id,
            path: envPath,
            project: data.name || data.id
          });
          modified = true;
          log(`[Prune Invalid] Pruned ghost environment: "${env.name}" (path missing: ${envPath})`);
        }
      }
      data.environments.environments = validEnvironments;
    }

    if (modified) {
      try {
        fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
        log(`[Prune Invalid] Updated project registry: ${file}`);
      } catch (e) {}
    }

    if (projectRoot && fs.existsSync(projectRoot)) {
      try {
        execSync('git worktree prune', {
          cwd: projectRoot,
          stdio: ['pipe', 'pipe', 'ignore'],
          timeout: 4000
        });
      } catch (e) {}
    }
  }

  return {
    success: true,
    prunedCount: totalPruned,
    prunedList,
    message: totalPruned > 0 ? `Successfully pruned ${totalPruned} invalid worktree records` : `No invalid worktrees detected`
  };
}

// ==================== 工作树自动管家 (Worktree Automation: Config Sync & Shared Build Cache) ====================
const processedWorktreeDirs = new Set();
let worktreeWatchDebounceTimer = null;

function handleNewWorktreeSync(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) return;
  const cfg = getStoredConfig();
  if (!cfg.ENABLE_MASTER || !cfg.ENABLE_WORKTREE_MANAGEMENT || !cfg.ENABLE_WORKTREE_AUTO_SYNC) {
    log('[Worktree Automation] Skipped sync: ENABLE_WORKTREE_AUTO_SYNC is disabled in settings');
    return;
  }
  const normTarget = path.resolve(targetDir);
  if (processedWorktreeDirs.has(normTarget)) return;

  const gitFile = path.join(normTarget, '.git');
  if (!fs.existsSync(gitFile)) return;

  processedWorktreeDirs.add(normTarget);

  try {
    log(`[Worktree Automation] New worktree detected: ${normTarget}`);
    // 1. 从 .git 文件提取主仓库根目录
    let mainRoot = '';
    try {
      const gitContent = fs.readFileSync(gitFile, 'utf8');
      const m = gitContent.match(/gitdir:\s*(.*)/i);
      if (m) {
        let gd = m[1].trim();
        const idx = gd.toLowerCase().indexOf('/.git/worktrees') !== -1 ? gd.toLowerCase().indexOf('/.git/worktrees') : gd.toLowerCase().indexOf('\\.git\\worktrees');
        if (idx !== -1) {
          mainRoot = uriToLocalPath(gd.slice(0, idx));
        }
      }
    } catch (e) {}

    const parts = normTarget.split(/[\\/]/).filter(Boolean);
    const branchName = parts.pop();
    const projectName = parts.pop();

    if (!mainRoot && projectName) {
      const configs = findProjectConfigFiles(null, projectName);
      if (configs.length > 0 && configs[0].data?.projectResources?.resources) {
        for (const res of configs[0].data.projectResources.resources) {
          if (res.gitFolder?.folderUri) {
            mainRoot = uriToLocalPath(res.gitFolder.folderUri);
            break;
          }
        }
      }
    }

    if (!mainRoot || !fs.existsSync(mainRoot)) {
      log(`[Worktree Automation] Could not locate main project root for worktree: ${normTarget}`);
      return;
    }

    log(`[Worktree Automation] Main project root identified: ${mainRoot}`);
    let syncedFiles = [];
    let sharedCacheEnabled = false;

    // 2. 自动同步主工程中未被 git 追踪的关键配置文件 (.env*, local.properties, config.json 等)
    try {
      const filesInMain = fs.readdirSync(mainRoot);
      const candidates = filesInMain.filter(fn => {
        const lower = fn.toLowerCase();
        if (lower.startsWith('.env') && !lower.endsWith('.example') && !lower.endsWith('.sample')) return true;
        if (lower === 'local.properties') return true;
        if (lower === 'config.json' || lower.endsWith('.local.json') || lower === 'settings.local.json') return true;
        return false;
      });

      for (const fn of candidates) {
        const srcFile = path.join(mainRoot, fn);
        const dstFile = path.join(normTarget, fn);
        if (fs.existsSync(srcFile) && !fs.existsSync(dstFile)) {
          try {
            fs.copyFileSync(srcFile, dstFile);
            syncedFiles.push(fn);
            log(`[Worktree Automation] Copied config file: ${fn} -> ${dstFile}`);
          } catch (copyErr) {
            log(`[Worktree Automation] Failed to copy config ${fn}:`, copyErr.message);
          }
        }
      }
    } catch (syncErr) {
      log(`[Worktree Automation] Config sync error:`, syncErr.message);
    }

    // 2.2 自动同步 models 目录中未被 git 追踪的大模型文件 (*.onnx, *.bin, *.pt 等)
    try {
      const srcModelsDir = path.join(mainRoot, 'models');
      const dstModelsDir = path.join(normTarget, 'models');
      if (fs.existsSync(srcModelsDir)) {
        const syncDirModels = (sDir, dDir) => {
          let count = 0;
          if (!fs.existsSync(dDir)) fs.mkdirSync(dDir, { recursive: true });
          const entries = fs.readdirSync(sDir, { withFileTypes: true });
          for (const ent of entries) {
            const sPath = path.join(sDir, ent.name);
            const dPath = path.join(dDir, ent.name);
            if (ent.isDirectory()) {
              count += syncDirModels(sPath, dPath);
            } else if (ent.isFile()) {
              const lower = ent.name.toLowerCase();
              const isModel = lower.endsWith('.onnx') || lower.endsWith('.bin') || lower.endsWith('.pt') || lower.endsWith('.safetensors');
              if (isModel && !fs.existsSync(dPath)) {
                try {
                  fs.copyFileSync(sPath, dPath);
                  count++;
                  log(`[Worktree Automation] Synced model file: ${ent.name}`);
                } catch (e) {
                  log(`[Worktree Automation] Failed to copy model ${ent.name}:`, e.message);
                }
              }
            }
          }
          return count;
        };
        const syncedModelsCount = syncDirModels(srcModelsDir, dstModelsDir);
        if (syncedModelsCount > 0) {
          syncedFiles.push(`${syncedModelsCount} model files`);
        }
      }
    } catch (modelErr) {
      log(`[Worktree Automation] Models sync error:`, modelErr.message);
    }


    // 3. 共享编译缓存配置
    // 3.1 Rust 项目共享 target-dir (避免每个分支膨胀数 GB)
    const cargoToml = path.join(normTarget, 'Cargo.toml');
    const mainCargoToml = path.join(mainRoot, 'Cargo.toml');
    if (fs.existsSync(cargoToml) || fs.existsSync(mainCargoToml)) {
      try {
        const sharedTargetDir = path.join(os.homedir(), '.cargo', 'shared-target', projectName || 'shared');
        fs.mkdirSync(sharedTargetDir, { recursive: true });
        const cargoConfigDir = path.join(normTarget, '.cargo');
        fs.mkdirSync(cargoConfigDir, { recursive: true });
        const cargoConfigFile = path.join(cargoConfigDir, 'config.toml');

        const normalizedTarget = sharedTargetDir.replace(/\\/g, '/');
        let configContent = '';
        if (fs.existsSync(cargoConfigFile)) {
          configContent = fs.readFileSync(cargoConfigFile, 'utf8');
        }

        if (!configContent.includes('target-dir')) {
          const appendContent = `\n[build]\ntarget-dir = "${normalizedTarget}"\n`;
          fs.appendFileSync(cargoConfigFile, appendContent, 'utf8');
          sharedCacheEnabled = true;
          log(`[Worktree Automation] Injected shared Rust cargo target-dir: ${normalizedTarget}`);
        } else {
          sharedCacheEnabled = true;
        }
      } catch (rustErr) {
        log(`[Worktree Automation] Failed to configure Cargo cache:`, rustErr.message);
      }
    }

    // 3.2 Android / Gradle 项目共享 build cache 与 SDK 路径
    const isGradle = fs.existsSync(path.join(normTarget, 'build.gradle')) ||
                     fs.existsSync(path.join(normTarget, 'build.gradle.kts')) ||
                     fs.existsSync(path.join(normTarget, 'settings.gradle')) ||
                     fs.existsSync(path.join(mainRoot, 'build.gradle'));
    if (isGradle) {
      try {
        const gradleProps = path.join(normTarget, 'gradle.properties');
        let propsContent = fs.existsSync(gradleProps) ? fs.readFileSync(gradleProps, 'utf8') : '';
        let modifiedProps = false;
        if (!propsContent.includes('org.gradle.caching')) {
          propsContent += '\norg.gradle.caching=true\norg.gradle.parallel=true\n';
          modifiedProps = true;
        }
        if (modifiedProps) {
          fs.writeFileSync(gradleProps, propsContent, 'utf8');
          sharedCacheEnabled = true;
          log(`[Worktree Automation] Injected Gradle build cache configuration into: ${gradleProps}`);
        }
      } catch (gradleErr) {
        log(`[Worktree Automation] Failed to configure Gradle cache:`, gradleErr.message);
      }
    }

    // 4. Client Notification: Send Toast to Antigravity UI
    const noticeDetails = [];
    if (syncedFiles.length > 0) noticeDetails.push(`synced configs (${syncedFiles.join(', ')})`);
    if (sharedCacheEnabled) noticeDetails.push('enabled shared build cache');
    const msg = noticeDetails.length > 0
      ? `[AGY Enhancer] Automatically ${noticeDetails.join(' and ')}`
      : `[AGY Enhancer] Automatically synced environment configs and enabled build cache`;

    sendToastNotification(msg);
    log(`[Worktree Automation] Automation finished: ${msg}`);
  } catch (err) {
    log(`[Worktree Automation] Error handling new worktree:`, err.message);
  }
}

function initWorktreeWatcher() {
  const globalWtRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'worktrees');
  try {
    if (!fs.existsSync(globalWtRoot)) {
      fs.mkdirSync(globalWtRoot, { recursive: true });
    }
  } catch (e) {}

  try {
    fs.watch(globalWtRoot, { recursive: true }, (eventType, filename) => {
      if (!filename) return;
      const parts = filename.split(/[\\/]/).filter(Boolean);
      if (parts.length >= 2) {
        const proj = parts[0];
        const branch = parts[1];
        const lowerBranch = branch.toLowerCase();
        if (['main', 'master', 'trunk', 'default'].includes(lowerBranch)) return;

        const wtDir = path.join(globalWtRoot, proj, branch);
        if (worktreeWatchDebounceTimer) clearTimeout(worktreeWatchDebounceTimer);
        worktreeWatchDebounceTimer = setTimeout(() => {
          let attempts = 0;
          const checkReady = () => {
            if (fs.existsSync(path.join(wtDir, '.git'))) {
              handleNewWorktreeSync(wtDir);
            } else if (attempts < 6 && fs.existsSync(wtDir)) {
              attempts++;
              setTimeout(checkReady, 500);
            }
          };
          checkReady();
        }, 600);
      }
    });
    log(`[Worktree Automation] File watcher active on: ${globalWtRoot}`);
  } catch (e) {
    log(`[Worktree Automation] Failed to initialize file watcher on ${globalWtRoot}:`, e.message);
  }
}

// ==================== 版本更新与在线下载工具函数 ====================
function compareVersions(v1, v2) {
  if (!v1 || !v2) return 0;
  const clean1 = String(v1).trim().replace(/^v/i, '');
  const clean2 = String(v2).trim().replace(/^v/i, '');
  const parts1 = clean1.split(/[.-]/).map(p => isNaN(p) ? p : parseInt(p, 10));
  const parts2 = clean2.split(/[.-]/).map(p => isNaN(p) ? p : parseInt(p, 10));
  const len = Math.max(parts1.length, parts2.length);
  for (let i = 0; i < len; i++) {
    const p1 = parts1[i] !== undefined ? parts1[i] : 0;
    const p2 = parts2[i] !== undefined ? parts2[i] : 0;
    if (typeof p1 === 'number' && typeof p2 === 'number') {
      if (p1 > p2) return 1;
      if (p1 < p2) return -1;
    } else {
      const s1 = String(p1);
      const s2 = String(p2);
      if (s1 > s2) return 1;
      if (s1 < s2) return -1;
    }
  }
  return 0;
}

function fetchJsonWithRedirect(urlStr, options = {}, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    if (maxRedirects < 0) {
      return reject(new Error('Too many redirects'));
    }
    const urlObj = new URL(urlStr);
    const client = urlObj.protocol === 'http:' ? http : https;
    const reqOptions = {
      hostname: urlObj.hostname,
      port: urlObj.port || (urlObj.protocol === 'http:' ? 80 : 443),
      path: urlObj.pathname + urlObj.search,
      method: options.method || 'GET',
      headers: Object.assign({
        'User-Agent': 'agy-enhancer-updater',
        'Accept': 'application/vnd.github.v3+json'
      }, options.headers || {})
    };

    const req = client.request(reqOptions, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const nextUrl = new URL(res.headers.location, urlStr).href;
        return resolve(fetchJsonWithRedirect(nextUrl, options, maxRedirects - 1));
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        let errBody = '';
        res.on('data', chunk => { errBody += chunk; });
        res.on('end', () => {
          reject(new Error(`HTTP ${res.statusCode}: ${errBody || res.statusMessage}`));
        });
        return;
      }
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          resolve(json);
        } catch (e) {
          reject(new Error('Failed to parse JSON response: ' + e.message));
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(options.timeout || 10000, () => {
      req.destroy(new Error('Request timed out'));
    });
    req.end();
  });
}

function resolveLatestTagFromWeb(repo) {
  return new Promise((resolve) => {
    const options = {
      hostname: 'github.com',
      port: 443,
      path: `/${repo}/releases/latest`,
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    };
    const req = https.request(options, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const loc = res.headers.location;
        const match = loc.match(/\/releases\/tag\/([^/?#]+)/);
        if (match && match[1]) {
          return resolve(match[1]);
        }
      }
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.setTimeout(8000, () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

function downloadFileWithRedirect(urlStr, destPath, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    if (maxRedirects < 0) {
      return reject(new Error('Too many redirects'));
    }
    const urlObj = new URL(urlStr);
    const client = urlObj.protocol === 'http:' ? http : https;
    const reqOptions = {
      hostname: urlObj.hostname,
      port: urlObj.port || (urlObj.protocol === 'http:' ? 80 : 443),
      path: urlObj.pathname + urlObj.search,
      method: 'GET',
      headers: {
        'User-Agent': 'agy-enhancer-updater',
        'Accept': 'application/octet-stream, */*'
      }
    };

    const req = client.request(reqOptions, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const nextUrl = new URL(res.headers.location, urlStr).href;
        return resolve(downloadFileWithRedirect(nextUrl, destPath, maxRedirects - 1));
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        return reject(new Error(`Download failed with HTTP ${res.statusCode}: ${res.statusMessage}`));
      }

      const fileStream = fs.createWriteStream(destPath);
      res.pipe(fileStream);

      fileStream.on('finish', () => {
        fileStream.close(resolve);
      });
      fileStream.on('error', (err) => {
        try { fs.unlinkSync(destPath); } catch (_) {}
        reject(err);
      });
    });

    req.on('error', reject);
    req.setTimeout(45000, () => {
      req.destroy(new Error('Download timed out'));
    });
    req.end();
  });
}

// ==================== 内置轻量设置微服务 (Embedded Settings Server) ====================
function startEmbeddedSettingsServer() {
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlPath = req.url.split('?')[0];

    if (req.method === 'GET' || req.method === 'HEAD') {
      let filePath = null;
      if (urlPath === '/' || urlPath === '/settings.html') {
        filePath = settingsHtmlFile;
      } else if (urlPath.startsWith('/docs/') || urlPath.startsWith('/assets/') || urlPath.startsWith('/scripts/')) {
        const rootDir = path.resolve(__dirname, '..');
        const candidate = path.resolve(rootDir, '.' + urlPath);
        if (candidate.toLowerCase().startsWith(rootDir.toLowerCase()) && fs.existsSync(candidate) && !fs.statSync(candidate).isDirectory()) {
          filePath = candidate;
        }
      }

      if (filePath) {
        const ext = path.extname(filePath).toLowerCase();
        const mimeMap = {
          '.html': 'text/html; charset=utf-8',
          '.js': 'application/javascript; charset=utf-8',
          '.css': 'text/css; charset=utf-8',
          '.svg': 'image/svg+xml',
          '.ico': 'image/x-icon',
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.json': 'application/json; charset=utf-8'
        };
        res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
    }

    if (req.method === 'GET' && (urlPath === '/api/ping' || urlPath === '/ping')) {
      if (isShuttingDown) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end('{"ok":false,"shuttingDown":true}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/config') {
      const config = getStoredConfig();
      const wsOpenState = (typeof WebSocket !== 'undefined' && WebSocket.OPEN) ? WebSocket.OPEN : 1;
      const cdpConnected = Boolean(currentWs && currentWs.readyState === wsOpenState);
      const shortcutsConfigured = Boolean(
        lastShortcutCheckResult &&
        ((lastShortcutCheckResult.updated?.length || 0) + (lastShortcutCheckResult.alreadyConfigured?.length || 0) > 0)
      );

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        success: true,
        config,
        status: {
          serverPid: process.pid,
          daemonRunning: true,
          daemonPid: process.pid,
          version: getAppVersion(),
          cdpConnected,
          cdpPort: cdpConnected ? lastPort : null,
          cdpReason: cdpConnected ? 'connected' : cdpStatusReason,
          shortcutsConfigured,
          updatedShortcuts: lastShortcutCheckResult?.updated || []
        }
      }));
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/cdp/fix-shortcuts') {
      try {
        const result = configureAntigravityShortcuts(true);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: true, result }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ success: false, error: err?.message || 'Internal error' }));
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/config') {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 1e6) req.destroy();
      });
      req.on('end', () => {
        try {
          const newConfig = JSON.parse(body);
          if (typeof newConfig.ENABLE_AUTOSTART === 'boolean') {
            setAutostart(newConfig.ENABLE_AUTOSTART);
          } else if (newConfig.ENABLE_AUTOSTART === 'true' || newConfig.ENABLE_AUTOSTART === 'false') {
            const bVal = (newConfig.ENABLE_AUTOSTART === 'true');
            setAutostart(bVal);
            newConfig.ENABLE_AUTOSTART = bVal;
          }
          if (typeof newConfig.ENABLE_SYSTEM_TRAY === 'boolean') {
            manageSystemTray(newConfig.ENABLE_SYSTEM_TRAY);
          } else if (newConfig.ENABLE_SYSTEM_TRAY === 'true' || newConfig.ENABLE_SYSTEM_TRAY === 'false') {
            const bVal = (newConfig.ENABLE_SYSTEM_TRAY === 'true');
            manageSystemTray(bVal);
            newConfig.ENABLE_SYSTEM_TRAY = bVal;
          }
          const saved = saveStoredConfig(newConfig);

          // 取消可能排队的文件监听防抖，避免与下方即时热重载重复触发
          if (configDebounceTimer) {
            clearTimeout(configDebounceTimer);
            configDebounceTimer = null;
          }

          // 核心优势：配置保存瞬间，直接内存热重载注入客户端！
          if (currentWs) {
            log('[Settings API] Instant hot-reload triggered by user config save');
            injectEnhancer(currentWs);
          }

          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            success: true,
            message: '配置已成功保存并同步落盘与热重载',
            config: saved
          }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: err?.message || 'Invalid JSON' }));
        }
      });
      return;
    }

    // ==================== 工作树管理 API 接口 ====================
    if (req.method === 'POST' && urlPath === '/api/worktree/check-status') {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 1e6) req.destroy();
      });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const result = checkWorktreeStatus(payload);
          res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: err?.message || 'Internal error' }));
        }
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/worktree/sync-env') {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 1e6) req.destroy();
      });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const targetDir = uriToLocalPath(payload.targetDir || payload.folderUri);
          if (targetDir && fs.existsSync(targetDir)) {
            handleNewWorktreeSync(targetDir);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ success: true, message: 'Sync triggered' }));
          } else {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ success: false, error: 'Target directory not found' }));
          }
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: err?.message || 'Internal error' }));
        }
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/worktree/purge') {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 1e6) req.destroy();
      });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const result = executePurgeWorktree(payload);
          res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: err?.message || 'Internal error' }));
        }
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/worktree/prune-invalid') {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 1e6) req.destroy();
      });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const result = executePruneInvalidWorktrees(payload);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: err?.message || 'Internal error' }));
        }
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/open-folder') {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 1e6) req.destroy();
      });
      req.on('end', () => {
        try {
          const { path: rawPath, folderUri, branchName, projectId, projectName } = JSON.parse(body || '{}');
          let target = '';
          if (rawPath === 'logs' || rawPath === 'log_dir' || (rawPath && rawPath.toLowerCase().includes('agy-loader.log'))) {
            target = path.join(defaultAppData, 'antigravity');
          } else {
            target = uriToLocalPath(folderUri || rawPath);
          }
          if (!target || !fs.existsSync(target)) {
            // 智能反查物理路径
            if (branchName) {
              const homeDir = os.homedir();
              const globalWtDir = path.join(homeDir, '.gemini', 'antigravity', 'worktrees');
              if (fs.existsSync(globalWtDir)) {
                try {
                  const subdirs = fs.readdirSync(globalWtDir, { withFileTypes: true }).filter(d => d.isDirectory());
                  for (const sub of subdirs) {
                    const cand = path.join(globalWtDir, sub.name, branchName);
                    if (fs.existsSync(cand)) {
                      target = cand;
                      break;
                    }
                  }
                } catch (e) {}
              }
            }
            if (!target || !fs.existsSync(target)) {
              const configs = findProjectConfigFiles(projectId, projectName, branchName, folderUri);
              for (const { data } of configs) {
                if (branchName && data.environments && Array.isArray(data.environments.environments)) {
                  for (const env of data.environments.environments) {
                    if (env.name === branchName || env.id === branchName) {
                      if (env.resources?.resources) {
                        for (const r of env.resources.resources) {
                          if (r.folderUri) {
                            const p = uriToLocalPath(r.folderUri);
                            if (p && fs.existsSync(p)) { target = p; break; }
                          }
                        }
                      }
                    }
                    if (target && fs.existsSync(target)) break;
                  }
                }
                if (!target || !fs.existsSync(target)) {
                  if (data.projectResources?.resources) {
                    for (const res of data.projectResources.resources) {
                      if (res.gitFolder?.folderUri) {
                        const p = uriToLocalPath(res.gitFolder.folderUri);
                        if (p && fs.existsSync(p)) { target = p; break; }
                      }
                    }
                  }
                }
                if (target && fs.existsSync(target)) break;
              }
            }
          }

          if (target && fs.existsSync(target)) {
            if (fs.statSync(target).isDirectory()) {
              exec(`explorer.exe "${target}"`);
            } else {
              exec(`explorer.exe /select,"${target}"`);
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ success: true, target }));
          } else {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ success: false, error: 'Directory not found', target }));
          }
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: err?.message || 'Internal error' }));
        }
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/open-terminal') {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 1e6) req.destroy();
      });
      req.on('end', () => {
        try {
          const { path: rawPath, folderUri, branchName, projectId, projectName } = JSON.parse(body || '{}');
          let target = uriToLocalPath(folderUri || rawPath);
          if (!target || !fs.existsSync(target)) {
            // 智能反查物理路径
            if (branchName) {
              const homeDir = os.homedir();
              const globalWtDir = path.join(homeDir, '.gemini', 'antigravity', 'worktrees');
              if (fs.existsSync(globalWtDir)) {
                try {
                  const subdirs = fs.readdirSync(globalWtDir, { withFileTypes: true }).filter(d => d.isDirectory());
                  for (const sub of subdirs) {
                    const cand = path.join(globalWtDir, sub.name, branchName);
                    if (fs.existsSync(cand)) {
                      target = cand;
                      break;
                    }
                  }
                } catch (e) {}
              }
            }
            if (!target || !fs.existsSync(target)) {
              const configs = findProjectConfigFiles(projectId, projectName, branchName, folderUri);
              for (const { data } of configs) {
                if (branchName && data.environments && Array.isArray(data.environments.environments)) {
                  for (const env of data.environments.environments) {
                    if (env.name === branchName || env.id === branchName) {
                      if (env.resources?.resources) {
                        for (const r of env.resources.resources) {
                          if (r.folderUri) {
                            const p = uriToLocalPath(r.folderUri);
                            if (p && fs.existsSync(p)) { target = p; break; }
                          }
                        }
                      }
                    }
                    if (target && fs.existsSync(target)) break;
                  }
                }
                if (!target || !fs.existsSync(target)) {
                  if (data.projectResources?.resources) {
                    for (const res of data.projectResources.resources) {
                      if (res.gitFolder?.folderUri) {
                        const p = uriToLocalPath(res.gitFolder.folderUri);
                        if (p && fs.existsSync(p)) { target = p; break; }
                      }
                    }
                  }
                }
                if (target && fs.existsSync(target)) break;
              }
            }
          }

          if (target && fs.existsSync(target)) {
            if (!fs.statSync(target).isDirectory()) {
              target = path.dirname(target);
            }
            exec(`wt.exe -d "${target}"`, (err) => {
              if (err) {
                const escaped = target.replace(/'/g, "''");
                exec(`start powershell.exe -NoExit -Command "Set-Location -LiteralPath '${escaped}'"`);
              }
            });
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ success: true, target }));
          } else {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ success: false, error: 'Target path not found', target }));
          }
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: err?.message || 'Internal error' }));
        }
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/check-update') {
      (async () => {
        try {
          let release = null;
          try {
            release = await fetchJsonWithRedirect(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, { timeout: 10000 });
          } catch (apiErr) {
            log('[CheckUpdate API] GitHub API query failed, trying web fallback redirect:', apiErr.message);
            const webTag = await resolveLatestTagFromWeb(GITHUB_REPO);
            if (webTag) {
              release = {
                tag_name: webTag,
                name: webTag,
                body: '请访问 GitHub Releases 页面查看完整更新日志。',
                html_url: `https://github.com/${GITHUB_REPO}/releases/tag/${webTag}`,
                published_at: new Date().toISOString(),
                assets: [
                  {
                    name: `agy-enhancer-${webTag}.zip`,
                    browser_download_url: `https://github.com/${GITHUB_REPO}/releases/download/${webTag}/agy-enhancer-${webTag}.zip`
                  }
                ]
              };
            } else {
              throw apiErr;
            }
          }

          let zipAsset = null;
          if (Array.isArray(release?.assets)) {
            zipAsset = release.assets.find(a => a.name && a.name.toLowerCase().endsWith('.zip'));
          }

          const latestTag = release?.tag_name || '';
          const currentVersion = getAppVersion();
          const hasUpdate = latestTag ? (compareVersions(latestTag, currentVersion) > 0) : false;
          const downloadUrl = zipAsset ? zipAsset.browser_download_url : (release?.zipball_url || `https://github.com/${GITHUB_REPO}/archive/refs/tags/${latestTag}.zip`);

          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            success: true,
            hasUpdate,
            currentVersion,
            latestVersion: latestTag,
            releaseName: release?.name || latestTag,
            releaseNotes: release?.body || '',
            downloadUrl,
            htmlUrl: release?.html_url || `https://github.com/${GITHUB_REPO}/releases`,
            publishedAt: release?.published_at || ''
          }));
        } catch (err) {
          log('[CheckUpdate API Error]', err.message);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            success: false,
            error: err.message,
            currentVersion: getAppVersion(),
            repoUrl: `https://github.com/${GITHUB_REPO}`
          }));
        }
      })();
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/do-update') {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 1e6) req.destroy();
      });
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          let downloadUrl = payload.downloadUrl;

          if (!downloadUrl) {
            let release = null;
            try {
              release = await fetchJsonWithRedirect(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, { timeout: 10000 });
            } catch (_) {}

            if (release && Array.isArray(release.assets)) {
              const zipAsset = release.assets.find(a => a.name && a.name.toLowerCase().endsWith('.zip'));
              downloadUrl = zipAsset ? zipAsset.browser_download_url : release.zipball_url;
            }

            if (!downloadUrl) {
              const webTag = await resolveLatestTagFromWeb(GITHUB_REPO);
              if (webTag) {
                downloadUrl = `https://github.com/${GITHUB_REPO}/releases/download/${webTag}/agy-enhancer-${webTag}.zip`;
              }
            }
          }

          if (!downloadUrl) {
            throw new Error('未找到可用的更新下载包地址');
          }

          const tempDir = path.join(os.tmpdir(), 'agy-enhancer-update');
          if (fs.existsSync(tempDir)) {
            try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
          }
          fs.mkdirSync(tempDir, { recursive: true });

          const zipPath = path.join(tempDir, 'update.zip');
          const extractDir = path.join(tempDir, 'extracted');
          fs.mkdirSync(extractDir, { recursive: true });

          log('[Update API] Downloading update package from:', downloadUrl);
          await downloadFileWithRedirect(downloadUrl, zipPath);
          log('[Update API] Download completed. Extracting using tar.exe...');

          execSync(`tar -xf "${zipPath}" -C "${extractDir}"`, { timeout: 25000 });
          log('[Update API] Extraction completed. Preparing update batch script...');

          let sourceDir = extractDir;
          const entries = fs.readdirSync(extractDir);
          if (entries.length === 1) {
            const singleSub = path.join(extractDir, entries[0]);
            if (fs.statSync(singleSub).isDirectory()) {
              sourceDir = singleSub;
            }
          }

          const rootDir = path.resolve(__dirname, '..');
          const cleanSource = sourceDir.replace(/\//g, '\\');
          const cleanRoot = rootDir.replace(/\//g, '\\');
          const cleanTemp = tempDir.replace(/\//g, '\\');
          const batPath = path.join(os.tmpdir(), 'apply-agy-enhancer-update.bat');

          const batContent = `@echo off
chcp 65001 >nul
title Antigravity Enhancer Auto Updater
echo [Update] Waiting for old process to exit...
timeout /t 2 /nobreak >nul

taskkill /F /IM agy-tray.exe >nul 2>&1

echo [Update] Overwriting program files...
xcopy "${cleanSource}\\*" "${cleanRoot}\\" /E /Y /I /Q >nul 2>&1

echo [Update] Restarting background service...
cd /d "${cleanRoot}"
if exist "${cleanRoot}\\agy-enhancer.exe" (
  start "" "${cleanRoot}\\agy-enhancer.exe"
) else if exist "${cleanRoot}\\scripts\\agy-enhancer.vbs" (
  wscript.exe "${cleanRoot}\\scripts\\agy-enhancer.vbs"
)

echo [Update] Cleaning temporary files...
timeout /t 2 /nobreak >nul
cd /d "%TEMP%"
rmdir /s /q "${cleanTemp}" >nul 2>&1
(goto) 2>nul & del "%~f0"
`;
          fs.writeFileSync(batPath, batContent, 'utf8');

          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            success: true,
            message: '更新包已就绪，正在应用更新并重启服务...'
          }));

          setTimeout(() => {
            log('[Update API] Spawning apply-agy-enhancer-update.bat and exiting daemon...');
            const child = spawn('cmd.exe', ['/c', batPath], {
              detached: true,
              stdio: 'ignore',
              windowsHide: true
            });
            child.unref();
            process.exit(0);
          }, 500);

        } catch (err) {
          log('[Update API Error]', err?.message || err);
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ success: false, error: err?.message || 'Update failed' }));
        }
      });
      return;
    }

    if (urlPath === '/api/shutdown') {
      log('[Shutdown API] Received graceful shutdown request.');
      isShuttingDown = true;
      stopPollingTimers();
      cleanupEnhancer();

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ success: true, message: 'Shutting down gracefully...' }));

      try { manageSystemTray(false); } catch (_) {}

      setTimeout(() => {
        log('[Shutdown API] Exiting daemon process gracefully.');
        try { if (currentWs) currentWs.close(); } catch (_) {}
        try { server.close(); } catch (_) {}
        process.exit(0);
      }, 150);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      log(`[Settings Server] Port ${SETTINGS_PORT} is in use, attempting graceful takeover...`);
      const probeReq = http.get(`http://127.0.0.1:${SETTINGS_PORT}/api/config`, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            const oldPid = json?.status?.daemonPid || json?.status?.serverPid;
            if (oldPid && oldPid !== process.pid) {
              log(`[Settings Server] Terminating previous daemon PID: ${oldPid}`);
              try { process.kill(oldPid, 'SIGKILL'); } catch (_) {}
              try { execSync(`taskkill /F /PID ${oldPid}`, { stdio: 'ignore' }); } catch (_) {}
              setTimeout(() => {
                server.listen(SETTINGS_PORT, '127.0.0.1', () => {
                  log(`[Settings Server] Embedded settings server listening at http://127.0.0.1:${SETTINGS_PORT}`);
                });
              }, 400);
            }
          } catch (e) {
            log('[Settings Server] Failed to parse takeover response:', e.message);
          }
        });
      });
      probeReq.on('error', (e) => {
        log('[Settings Server] Probe error during takeover:', e.message);
      });
    } else {
      log('[Settings Server Error]:', err.message);
    }
  });

  server.listen(SETTINGS_PORT, '127.0.0.1', () => {
    log(`[Settings Server] Embedded settings server listening at http://127.0.0.1:${SETTINGS_PORT}`);
  });
}
startEmbeddedSettingsServer();
initWorktreeWatcher();

// ==================== 核心服务启动后的自启与托盘初始化 ====================
try {
  const hasExistingConfig = fs.existsSync(configFile) || fs.existsSync(localConfigFile) || fs.existsSync(fallbackConfigFile);
  const rawInitialConfig = getRawStoredConfig();
  const initialConfig = getStoredConfig();
  const desiredAutostart = typeof rawInitialConfig.ENABLE_AUTOSTART === 'boolean'
    ? rawInitialConfig.ENABLE_AUTOSTART
    : DEFAULT_CONFIG.ENABLE_AUTOSTART;

  if (!hasExistingConfig) {
    // 1. 软件原始全新默认：开机自启开启，系统托盘关闭
    log('[Startup Init] First run detected. Configuring default autostart and saving initial config...');
    setAutostart(true);
    saveStoredConfig(initialConfig);
  } else {
    // 2. 非首次运行：严格尊重用户的历史持久化配置（读取原始 JSON，避免被 isAutostartEnabled() 覆盖）
    // 开机自启：若用户历史配置为开启，确保快捷方式存在；若用户历史已关闭，坚决保持关闭状态（绝不强加自启快捷方式）
    if (desiredAutostart) {
      if (!isAutostartEnabled()) {
        log('[Startup Init] User enabled autostart in config. Ensuring autostart shortcut exists...');
        setAutostart(true);
      }
    } else {
      if (isAutostartEnabled()) {
        log('[Startup Init] User disabled autostart in config. Ensuring autostart shortcut is removed...');
        setAutostart(false);
      }
    }
  }

  // 3. 系统托盘：软件原始默认关闭；若用户之后自行打开了，保持之前的打开状态并唤醒托盘
  if (initialConfig.ENABLE_SYSTEM_TRAY) {
    log('[Startup Init] User enabled system tray in configuration. Launching agy-tray.exe...');
    manageSystemTray(true);
  } else {
    log('[Startup Init] System tray is disabled by configuration. Running silently in pure background.');
  }

  // 4. 自动为 Antigravity 快捷方式补齐 --remote-debugging-port=0（兼容 v2.33.0+ 默认关闭 CDP 的变更）
  if (initialConfig.ENABLE_MASTER !== false) {
    configureAntigravityShortcuts(true);
  }
} catch (initErr) {
  log('[Startup Init Error]', initErr?.message || initErr);
}

