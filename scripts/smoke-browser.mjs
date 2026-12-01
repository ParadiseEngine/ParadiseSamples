// Serves a published browser sample and drives headless Chrome through its scenes, waiting for the
// page's SAMPLE-OK / SAMPLE-FAIL marker. Prints one Markdown table row per scene (label, scene,
// result, fps and cpuMs over the first 300 frames, then with STEADY_SECONDS the last window's fps
// and cpuMs, time to the marker, failure), and exits 1 if any scene fails or times out.
//
// Usage: node scripts/smoke-browser.mjs <site-directory> <label> <scene>...
// CHROME names the browser (default google-chrome). On Linux CI there is no GPU: Chrome's WebGPU
// runs on SwiftShader's Vulkan, so frame rates say nothing about GPU cost, but the page's
// cpuMs (managed time per frame) still compares runtimes on the same machine. SMOKE_GPU=1 uses
// the machine's GPU instead. SCENE_TIMEOUT_SECONDS bounds each scene (default 180).
// STEADY_SECONDS (default 0) keeps each passing scene running that much longer and reports the
// page's last one-second window as well, after shader compilation and warm-up.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';

const [siteArgument, label, ...scenes] = process.argv.slice(2);
if (!siteArgument || !label || scenes.length === 0) {
  console.error('Usage: node scripts/smoke-browser.mjs <site-directory> <label> <scene>...');
  process.exit(2);
}
const site = resolve(siteArgument);
const sceneTimeoutMs = Number(process.env.SCENE_TIMEOUT_SECONDS || 180) * 1000;
const steadySeconds = Number(process.env.STEADY_SECONDS || 0);
const types = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.map': 'application/json', '.wasm': 'application/wasm', '.dat': 'application/octet-stream',
};

const server = createServer(async (request, response) => {
  let path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  if (path.endsWith('/')) path += 'index.html';
  const file = join(site, normalize(path));
  if (!file.startsWith(site)) { response.writeHead(403).end(); return; }
  try {
    const body = await readFile(file);
    response.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(body);
  } catch {
    response.writeHead(404).end();
  }
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;

const debugPort = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(process.env.CHROME || 'google-chrome', [
  '--headless=new', '--no-sandbox', '--no-first-run', '--mute-audio',
  `--user-data-dir=${await mkdtemp(join(tmpdir(), 'paradise-smoke-'))}`,
  `--remote-debugging-port=${debugPort}`,
  '--enable-unsafe-webgpu',
  // WebGPU without a GPU: Dawn on SwiftShader's Vulkan.
  ...(process.env.SMOKE_GPU === '1' ? [] : [
    '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader',
    '--use-angle=swiftshader', '--disable-vulkan-surface',
  ]),
  '--window-size=1400,1000', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let chromeLog = '';
chrome.stderr.on('data', chunk => { chromeLog += chunk; });

const sleep = ms => new Promise(done => setTimeout(done, ms));
let target;
for (let attempt = 0; attempt < 100 && !target; attempt++) {
  await sleep(200);
  try {
    const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    target = targets.find(t => t.type === 'page');
  } catch { /* not listening yet */ }
}
if (!target) {
  console.error(`Chrome did not start:\n${chromeLog}`);
  process.exit(1);
}

const socket = new WebSocket(target.webSocketDebuggerUrl);
await once(socket, 'open');
let nextId = 0;
const pending = new Map();
let consoleLines = [];
socket.addEventListener('message', event => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  } else if (message.method === 'Runtime.consoleAPICalled') {
    consoleLines.push(`${message.params.type}: ${message.params.args.map(a => a.value ?? a.description ?? '').join(' ')}`);
  } else if (message.method === 'Runtime.exceptionThrown') {
    consoleLines.push(`exception: ${message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text}`);
  }
});
const send = (method, params = {}) => new Promise(done => {
  const id = ++nextId;
  pending.set(id, done);
  socket.send(JSON.stringify({ id, method, params }));
});
const evaluate = async expression =>
  (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;

await send('Runtime.enable');
await send('Page.enable');
let failed = false;
for (const scene of scenes) {
  consoleLines = [];
  const started = Date.now();
  await send('Page.navigate', { url: `${origin}/?scene=${scene}` });
  let status = '';
  while (Date.now() - started < sceneTimeoutMs) {
    await sleep(500);
    status = (await evaluate("document.getElementById('status')?.textContent ?? ''")) ?? '';
    if (/SAMPLE-(OK|FAIL)/.test(status)) break;
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  const ok = status.startsWith('SAMPLE-OK');
  if (!ok) failed = true;
  const fields = Object.fromEntries([...status.matchAll(/(\w+)=(\S+)/g)].map(m => [m[1], m[2]]));
  let steady = '';
  if (ok && steadySeconds > 0) {
    await sleep(steadySeconds * 1000);
    // "scene pbr | frame 1234 | 60.0 fps | 0.29 ms cpu/frame"
    const stats = (await evaluate("document.getElementById('stats')?.textContent ?? ''")) ?? '';
    const match = stats.match(/([\d.]+) fps \| ([\d.]+) ms cpu/);
    steady = match ? `${match[1]} | ${match[2]}` : ' | ';
  }
  console.log(`| ${label} | ${scene} | ${ok ? 'OK' : 'FAIL'} | ${fields.fps ?? ''} | ${fields.cpuMs ?? ''} | ${steadySeconds > 0 ? `${steady} | ` : ''}${seconds}s | ${ok ? '' : status.replaceAll('|', '/').slice(0, 200)} |`);
  if (!ok) console.error(`${label} ${scene}: ${status || 'no status (timed out)'}\n  ${consoleLines.slice(-30).join('\n  ')}`);
}

socket.close();
chrome.kill();
server.close();
process.exit(failed ? 1 : 0);
