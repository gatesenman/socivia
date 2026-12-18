// The desktop window. It is deliberately thin: it starts the home node (the same program
// `npm run web` starts) with the system's Node, and shows its pages in a locked-down window.
const { app, BrowserWindow, shell, Menu } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const readline = require('node:readline');

const root = path.resolve(__dirname, '../..');
let node = null;
let win = null;
let origin = null;

function startNode() {
  return new Promise((resolve, reject) => {
    const bin = process.env.HOMENODE_NODE_BIN || 'node';
    node = spawn(bin, [path.join(root, 'dist/node/main.js'), '--child', '--quiet'], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } });
    const rl = readline.createInterface({ input: node.stdout });
    rl.on('line', (line) => {
      const m = /^HOMENODE_READY (.+)$/.exec(line);
      if (m) resolve(JSON.parse(m[1]));
    });
    node.on('error', reject);
    node.on('exit', (code) => {
      reject(new Error(`The home node stopped (code ${code}).`));
      if (win) app.quit();
    });
  });
}

function createWindow(url) {
  origin = new URL(url).origin;
  win = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 720,
    minHeight: 520,
    show: false,
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false },
  });
  // The window only ever shows the app's own pages. Any other link opens in the system browser.
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https:\/\//i.test(target)) shell.openExternal(target);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, target) => {
    if (new URL(target).origin !== origin) e.preventDefault();
  });
  win.webContents.session.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'clipboard-sanitized-write'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => (win = null));
  win.loadURL(url);
}

// The window only talks to the home node on this computer. Turn off the browser engine's own
// background traffic (component updates, field trials, reporting).
for (const sw of ['disable-component-update', 'disable-background-networking', 'disable-domain-reliability', 'disable-breakpad', 'no-pings', 'disable-sync']) app.commandLine.appendSwitch(sw);
app.commandLine.appendSwitch('disable-features', 'OptimizationHints,MediaRouter,Translate,AutofillServerCommunication');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    try {
      const ready = await startNode();
      createWindow(ready.url);
    } catch (e) {
      console.error(e.message);
      app.exit(1);
    }
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    if (node && !node.killed) {
      try {
        node.stdin.end(); // the node stops when its input closes
      } catch {
        node.kill();
      }
    }
  });
}
