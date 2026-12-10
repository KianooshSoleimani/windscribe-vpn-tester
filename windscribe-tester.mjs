#!/usr/bin/env node

/**
 * Windscribe VPN — Location × Protocol Automated Tester (macOS / Windows)
 *
 * Loads locations from windscribe-locations.json, then tests every
 * combination of location × protocol:port via windscribe-cli.
 *
 * Prerequisites:
 *   - Node.js >= 18 (for built-in fetch)
 *   - npm i p-limit
 *   - Windscribe desktop app installed, running, and logged in
 *
 * Usage:
 *   node windscribe-tester.mjs [options]
 *
 * Examples:
 *   node windscribe-tester.mjs --protocols wireguard --ports 80 --continents asia
 *   node windscribe-tester.mjs --protocols wireguard,udp --ports 80,443
 *   node windscribe-tester.mjs --continents "north america,europe"
 *   node windscribe-tester.mjs                  # runs all tests (no filters)
 */

import { exec, execFile }                    from 'node:child_process';
import { promisify }               from 'node:util';
import { existsSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath }           from 'node:url';
import { dirname, join }           from 'node:path';
import { createInterface }         from 'node:readline';
import pLimit                      from 'p-limit';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

// ─── CLI argument parsing ────────────────────────────────────────────────────────

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { connectTimeoutMs: 30_000 };

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--auto') {
      opts.auto = true;
    } else if (args[i] === '--manual') {
      opts.manual = true;
    } else if (args[i] === '--diagnose') {
      opts.diagnose = true;
    } else if (args[i] === '--observe-seconds') {
      const value = args[++i] ?? '';
      if (!/^\d+$/.test(value) || Number(value) < 5 || Number(value) > 3600) {
        throw new Error('--observe-seconds expects a duration between 5 and 3600 seconds');
      }
      opts.observeSeconds = Number(value);
    } else if (args[i] === '--select-protocols') {
      opts.selectProtocols = true;
    } else if (args[i] === '--dry-run') {
      opts.dryRun = true;
    } else if (args[i] === '--free-only') {
      opts.freeOnly = true;
    } else if (args[i] === '--protocols') {
      opts.protocols = resolveNames(parseList(args[++i], '--protocols'), PROTOCOL_NAMES, 'protocol');
    } else if (args[i] === '--connect-timeout') {
      const value = args[++i] ?? '';
      const milliseconds = Number(value) * 1000;
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(milliseconds) || milliseconds <= 0) {
        throw new Error('--connect-timeout expects a positive number of seconds');
      }
      opts.connectTimeoutMs = milliseconds;
    } else if (args[i] === '--ports') {
      opts.ports = parsePorts(args[++i]);
    } else if (args[i] === '--locations') {
      opts.locations = parseList(args[++i], '--locations');
    } else if (args[i] === '--continents') {
      opts.continents = parseList(args[++i], '--continents').map((continent) => continent.toLowerCase());
    } else if (args[i] === '--help' || args[i] === '-h') {
      console.log(`Usage: node windscribe-tester.mjs [options]

Modes:
  --auto               Test all protocols and advertised ports at every cached location (default with no filters)
  --manual             Choose protocols, ports, and locations interactively
  --diagnose           Monitor one connection for unexpected drops

Options:
  --dry-run            Preview the plan without contacting Windscribe
  --observe-seconds <seconds>  Diagnostic observation duration (default: 60)
  --free-only          Include only locations available on the free plan
  --locations <list>   Comma-separated location names (e.g. "US East,United Kingdom")
  --protocols <list>   Comma-separated protocols (${PROTOCOL_NAMES.join(',')})
  --select-protocols   Select one or more protocols interactively
  --connect-timeout <seconds>  Maximum time to establish each connection (default: 30)
  --ports <list>       Comma-separated ports (e.g. 80,443)
  --continents <list>  Comma-separated continents (asia,europe,"north america",oceania,africa,"south america",antarctica)
  -h, --help           Show this help message

Examples:
  node windscribe-tester.mjs --protocols wireguard --ports 80 --continents asia
  node windscribe-tester.mjs --protocols wireguard,udp --ports 80,443
  node windscribe-tester.mjs --manual --free-only --dry-run
  node windscribe-tester.mjs --manual --diagnose --observe-seconds 90
  node windscribe-tester.mjs --auto`);
      process.exit(0);
    } else {
      throw new Error(`Invalid or incomplete option: ${args[i]}`);
    }
  }

  if (opts.observeSeconds && !opts.diagnose) throw new Error('--observe-seconds requires --diagnose');
  if (opts.auto && (opts.diagnose || opts.manual || opts.selectProtocols || opts.protocols || opts.ports ||
                    opts.locations || opts.continents || opts.freeOnly)) {
    throw new Error('--auto runs the full matrix. Omit --auto to use filters or the manual picker.');
  }
  if (opts.manual && (opts.selectProtocols || opts.protocols || opts.ports || opts.locations)) {
    throw new Error('--manual prompts for protocols, ports and locations. Use --continents or --free-only to narrow its location list.');
  }
  if (opts.selectProtocols && opts.protocols) throw new Error('Use either --select-protocols or --protocols');
  return opts;
}

function parseList(value, label) {
  const items = (value ?? '').split(',').map((item) => item.trim());
  if (items.some((item) => !item || item.startsWith('--'))) {
    throw new Error(`${label} expects a comma-separated list`);
  }
  return items;
}

function parsePorts(value) {
  return [...new Set(parseList(value, '--ports').map((port) => {
    const number = Number(port);
    if (!/^\d+$/.test(port) || number < 1 || number > 65535) throw new Error(`Invalid port "${port}"`);
    return number;
  }))];
}

function resolveNames(items, names, label, numbered = false) {
  const choices = new Map(names.map((name) => [name.toLowerCase(), name]));
  return [...new Set(items.map((item) => {
    const byNumber = numbered && /^\d+$/.test(item) ? names[Number(item) - 1] : undefined;
    const match = byNumber ?? choices.get(item.toLowerCase());
    if (!match) throw new Error(`Unknown ${label} "${item}"`);
    return match;
  }))];
}

function portsByProtocol(pairs) {
  const groups = new Map();
  for (const [protocol, port] of pairs) {
    if (!groups.has(protocol)) groups.set(protocol, []);
    groups.get(protocol).push(port);
  }
  return [...groups].map(([protocol, ports]) => `  ${protocol.padEnd(10)} ${ports.join(', ')}`).join('\n');
}

function pairsFor(protocols) {
  return ALL_PROTOCOL_PORTS.filter(([protocol]) => !protocols || protocols.includes(protocol));
}

async function pickTargets(options, locations) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();

  async function ask(prompt, parse) {
    while (true) {
      process.stdout.write(`  ${prompt} `);
      const { done, value } = await lines.next();
      if (done) throw new Error('Selection ended before the test plan was complete');
      try {
        const raw = value.trim();
        if (raw.toLowerCase() === 'all' && !options.diagnose) return undefined;
        const selected = parse(raw);
        if (options.diagnose && selected.length !== 1) throw new Error('Select exactly one item for this diagnostic');
        return selected;
      } catch (err) {
        if (!process.stdin.isTTY) throw err;
        console.error(`  ${err.message}`);
      }
    }
  }

  try {
    console.log('  Protocols');
    PROTOCOL_NAMES.forEach((name, index) => console.log(`  ${index + 1}) ${name}`));
    options.protocols = await ask(options.diagnose ? 'One protocol number or name:' : 'Protocol numbers or names (e.g. 1,2 or all):', (value) =>
      resolveNames(parseList(value, 'Protocols'), PROTOCOL_NAMES, 'protocol', true));
    if (!options.manual) return;

    const availablePairs = pairsFor(options.protocols);
    console.log('\n  Available ports by protocol');
    console.log(portsByProtocol(availablePairs));
    options.ports = await ask(options.diagnose ? 'One port number:' : 'Port numbers (e.g. 443,80 or all):', (value) => {
      const ports = parsePorts(value);
      checkPorts(ports, availablePairs);
      return ports;
    });

    console.log('\n  Locations');
    const names = locations.map((location) => location.name);
    for (let index = 0; index < locations.length; index += 2) {
      const entries = locations.slice(index, index + 2).map((location, offset) =>
        `${String(index + offset + 1).padStart(3)}) ${location.name} [${location.country_code}]${location.premium_only ? ' *' : ''}`);
      console.log(`  ${entries[0].padEnd(44)}${entries[1] ?? ''}`);
    }
    console.log('  * Premium location');
    options.locations = await ask(options.diagnose ? 'One location number or name:' : 'Location numbers or names (e.g. 1,3 or all):', (value) =>
      resolveNames(parseList(value, 'Locations'), names, 'location', true));
  } finally {
    input.close();
  }
}

function checkPorts(ports, pairs) {
  const available = new Set(pairs.map(([, port]) => port));
  const unsupported = ports.filter((port) => !available.has(port));
  if (unsupported.length > 0) {
    throw new Error(`Unavailable for the selected protocols: ${unsupported.join(', ')}. Available ports: ${[...available].sort((a, b) => a - b).join(', ')}`);
  }
}

// ─── Configuration ──────────────────────────────────────────────────────────────

// Each entry is [protocol, port] — syntax: windscribe-cli connect "Loc" protocol:port
const ALL_PROTOCOL_PORTS = [
  // WireGuard
  ['wireguard', 443], ['wireguard', 80], ['wireguard', 53],
  ['wireguard', 123], ['wireguard', 1194], ['wireguard', 65142],
  // UDP (OpenVPN)
  ['udp', 443], ['udp', 80], ['udp', 53],
  ['udp', 123], ['udp', 1194], ['udp', 54783],
  // TCP (OpenVPN)
  ['tcp', 443], ['tcp', 587], ['tcp', 21], ['tcp', 22], ['tcp', 80],
  ['tcp', 123], ['tcp', 3306], ['tcp', 8080], ['tcp', 54783], ['tcp', 1194],
  // WStunnel
  ['wstunnel', 443],
  // Stealth
  ['stealth', 443], ['stealth', 587], ['stealth', 21], ['stealth', 22],
  ['stealth', 80], ['stealth', 123], ['stealth', 3306], ['stealth', 8080],
  ['stealth', 54783], ['stealth', 8443],
  // IKEv2
  ['ikev2', 500],
];

const PROTOCOL_NAMES = [...new Set(ALL_PROTOCOL_PORTS.map(([protocol]) => protocol))];

const LOCATIONS_FILE     = join(__dirname, 'windscribe-locations.json');
const IS_WIN             = process.platform === 'win32';
const DEFAULT_WINDOWS_CLI = IS_WIN
  ? join(process.env.ProgramFiles || 'C:\\Program Files', 'Windscribe', 'windscribe-cli.exe')
  : null;
const CLI = IS_WIN
  ? (existsSync(DEFAULT_WINDOWS_CLI) ? DEFAULT_WINDOWS_CLI : 'windscribe-cli.exe')
  : 'windscribe-cli';

const MAX_RETRIES        = 0;          // no retries, single attempt per test
const POLL_INTERVAL_MS   = 500;
const DISCONNECT_TIMEOUT_MS = 10_000;
const PING_TIMEOUT_S     = 5;

// windscribe-cli supports only ONE tunnel at a time
const CONCURRENCY = 1;

// ─── State ──────────────────────────────────────────────────────────────────────

const results  = [];
let   aborted  = false;

// ─── Utilities ──────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run a CLI command and return only the non-JSON human-readable lines.
 * windscribe-cli on macOS prefixes output with JSON log lines like:
 *   {"tm": "...", "lvl": "info", "mod": "cli", "msg": "..."}
 * We strip those and return the plain text portion.
 */
async function run(args, timeoutMs) {
  const { stdout, stderr } = await execFileAsync(CLI, args, { timeout: timeoutMs, windowsHide: true });
  const allOutput = (stdout + '\n' + stderr);
  const lines = allOutput.split('\n')
    .filter((l) => l.trim() && !l.trim().startsWith('{'))
    .map((l) => l.trim());
  return lines.join('\n');
}

/** Run command and return ALL output (including JSON log lines) */
async function runRaw(cmd, timeoutMs = 15_000) {
  try {
    const { stdout, stderr } = await execAsync(cmd, { timeout: timeoutMs });
    return (stdout + '\n' + stderr).trim();
  } catch (err) {
    // execAsync rejects on non-zero exit — still return whatever output we got
    const out = ((err.stdout ?? '') + '\n' + (err.stderr ?? '')).trim();
    if (out) return out;
    throw err;
  }
}

function csvEscape(value) {
  if (value == null) return '';
  const str = String(value);
  return str.includes(',') || str.includes('"') || str.includes('\n')
    ? `"${str.replace(/"/g, '""')}"`
    : str;
}

function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

// ─── Location fetching ──────────────────────────────────────────────────────────

function loadLocations(continents) {
  const raw = readFileSync(LOCATIONS_FILE, 'utf-8');
  const json = JSON.parse(raw);

  const locationsMap = json?.data?.locations;
  if (!locationsMap || typeof locationsMap !== 'object') {
    throw new Error('Unexpected structure in windscribe-locations.json');
  }

  const locations = [];
  for (const [id, loc] of Object.entries(locationsMap)) {
    locations.push({
      id,
      name:         loc.name,
      country_code: loc.country_code,
      continent:    loc.continent,
      premium_only: !!loc.premium_only,
      p2p:          !!loc.p2p,
      pop_count:    loc.pops_enabled,
    });
  }

  if (locations.length === 0) {
    throw new Error('No locations found in windscribe-locations.json');
  }

  // Filter by continent if --continents was provided
  if (continents) {
    const filtered = locations.filter((l) => continents.includes(l.continent.toLowerCase()));
    if (filtered.length === 0) {
      const available = [...new Set(locations.map((l) => l.continent))].join(', ');
      throw new Error(`No locations match continents: ${continents.join(', ')}. Available: ${available}`);
    }
    return filtered;
  }

  return locations;
}

// ─── Windscribe CLI helpers ─────────────────────────────────────────────────────

async function connect(locationName, protocol, port, timeoutMs) {
  // The non-blocking request can exit before the app updates its status.
  try {
    await run(['connect', '-n', locationName, `${protocol}:${port}`], Math.min(10_000, timeoutMs));
  } catch { /* confirm the outcome by polling status */ }
}

async function discoverProtocolPorts() {
  const discovered = [];
  for (const protocol of PROTOCOL_NAMES) {
    try {
      // The desktop CLI accepts one command at a time.
      const output = await run(['ports', protocol], 3_000);
      const ports = new Set();
      for (const line of output.split('\n')) {
        const list = line.replace(/^(?:.*\bports\b[^:]*|[a-z][a-z0-9]*)\s*:\s*/i, '').trim();
        if (!/^\d+(?:[\s,]+\d+)*$/.test(list)) continue;
        for (const value of list.split(/[\s,]+/)) {
          const port = Number(value);
          if (port > 0 && port <= 65535) ports.add(port);
        }
      }
      if (ports.size === 0) return null;
      for (const port of ports) discovered.push([protocol, port]);
    } catch {
      return null;
    }
  }
  return discovered;
}

async function getStatusDetails(timeoutMs) {
  const output = await run(['status'], timeoutMs);
  const details = {};
  for (const line of output.split('\n')) {
    const match = line.match(/^(.+?):\s+(.+)$/);
    if (match) details[match[1].trim()] = match[2].trim();
  }
  return details;
}

function connectionState(details) {
  const value = Object.entries(details).find(([name]) => /^(connect state|connection)$/i.test(name))?.[1];
  return value?.match(/^(connected|disconnected|connecting|disconnecting|error)\b/i)?.[1].toLowerCase();
}

function reportedPort(details) {
  const value = details.Port ?? details.Protocol?.match(/:(\d{1,5})\s*$/)?.[1];
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

async function* pollStatus(deadline, shouldStop = () => false) {
  while (Date.now() < deadline && !shouldStop()) {
    const timeoutMs = Math.min(10_000, deadline - Date.now());
    if (timeoutMs <= 0) return;
    try {
      yield await getStatusDetails(timeoutMs);
    } catch { /* retry transient status errors within the deadline */ }

    const remaining = deadline - Date.now();
    if (remaining > 0 && !shouldStop()) await sleep(Math.min(POLL_INTERVAL_MS, remaining));
  }
}

async function disconnect() {
  const deadline = Date.now() + DISCONNECT_TIMEOUT_MS;
  try { await run(['disconnect', '-n'], DISCONNECT_TIMEOUT_MS); } catch { /* check actual state */ }
  for await (const details of pollStatus(deadline)) {
    if (connectionState(details) === 'disconnected') return;
  }
  throw new Error('Windscribe did not confirm it disconnected within 10s');
}

async function waitForConnection(started, timeoutMs, shouldStop) {
  for await (const details of pollStatus(started + timeoutMs, shouldStop)) {
    const state = connectionState(details);
    if (state === 'connected') return details;
    if ((state === 'disconnected' || state === 'error') && Date.now() - started >= 8_000) {
      throw new Error('Connection failed (app reported Disconnected/Error)');
    }
  }
  throw new Error(`Connection timed out after ${timeoutMs / 1000}s`);
}

async function fetchPublicIP(timeoutMs = 10_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch('https://api.ipify.org?format=text', {
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`ipify HTTP ${res.status}`);
    return (await res.text()).trim();
  } finally {
    clearTimeout(timer);
  }
}

async function measureLatency(timeoutMs = (PING_TIMEOUT_S + 5) * 1000) {
  const waitMs = Math.min(PING_TIMEOUT_S * 1000, timeoutMs);
  const cmd = IS_WIN
    ? `ping -n 1 -w ${waitMs} 1.1.1.1`
    : `ping -c 1 -W ${process.platform === 'darwin' ? waitMs : Math.ceil(waitMs / 1000)} 1.1.1.1`;

  const output = await runRaw(cmd, timeoutMs);
  const match = output.match(/time[=<]\s*([\d.]+)\s*ms/i);
  return match ? parseFloat(match[1]) : null;
}

// ─── Connection diagnostics ──────────────────────────────────────────────────────

function diagnosticStatus(details) {
  return {
    state: connectionState(details) ?? 'unknown',
    protocol: details.Protocol ?? null,
    port: reportedPort(details),
    reason: details['Disconnect reason'] ?? details['Connection reason'] ?? details['Error message'] ?? details.Error ?? null,
  };
}

async function observeConnection(report, shouldStop) {
  const start = Date.now();
  const deadline = start + report.observe_seconds * 1000;
  let previousIP;

  while (!shouldStop() && Date.now() < deadline) {
    const sampled = Date.now();
    const timeout = Math.min(2_000, deadline - sampled);
    if (timeout <= 0) break;
    const [status, ping, https] = await Promise.allSettled([
      getStatusDetails(timeout),
      measureLatency(timeout),
      fetchPublicIP(timeout),
    ]);
    const sample = {
      timestamp: new Date(sampled).toISOString(),
      elapsed_ms: sampled - start,
      ...(status.status === 'fulfilled' ? diagnosticStatus(status.value) : { state: 'unknown', reason: null }),
      status_error: status.status === 'rejected' ? (status.reason.killed ? 'status timed out' : 'status command failed') : null,
      ping_ms: ping.status === 'fulfilled' ? ping.value : null,
      https_ok: https.status === 'fulfilled' && Boolean(https.value),
      https_error: https.status === 'rejected' ? https.reason.message : null,
      ip_changed: false,
    };
    if (sample.https_ok) {
      sample.ip_changed = Boolean(previousIP && previousIP !== https.value);
      previousIP = https.value;
    }
    report.samples.push(sample);
    console.log(`  +${(sample.elapsed_ms / 1000).toFixed(1)}s | VPN ${sample.state} | ping ${sample.ping_ms ?? 'failed'}${sample.ping_ms === null ? '' : ' ms'} | HTTPS ${sample.https_ok ? 'OK' : 'failed'}${sample.ip_changed ? ' | public IP changed' : ''}`);
    if (sample.reason) console.log(`    Windscribe: ${sample.reason}`);
    if (shouldStop()) return 'interrupted';
    if (sample.state !== 'connected' && sample.state !== 'unknown') return 'tunnel_interrupted';
    const delay = Math.min(deadline, sampled + 2_000) - Date.now();
    if (delay > 0) await sleep(delay);
  }

  if (shouldStop()) return 'interrupted';
  if (report.samples.length === 0 || report.samples.every((sample) => sample.state === 'unknown')) return 'status_unavailable';
  if (report.samples.some((sample) => sample.state === 'connected' && sample.ping_ms === null && !sample.https_ok)) {
    return 'connectivity_probes_failed';
  }
  if (report.samples.some((sample) => sample.state === 'unknown')) return 'status_incomplete';
  if (report.samples.some((sample) => sample.ping_ms === null || !sample.https_ok || sample.ip_changed)) return 'probe_anomaly';
  return 'stable';
}

async function runDiagnostics(location, [protocol, port], options) {
  const report = {
    started_at: new Date().toISOString(),
    location: location.name, protocol, port,
    observe_seconds: options.observeSeconds ?? 60,
    connected_at: null,
    connected_status: null,
    outcome: null,
    failure: null,
    samples: [],
    cleanup: null,
  };
  let stopped = false;
  let connectionRequested = false;
  const stop = () => { stopped = true; };
  const shouldStop = () => stopped;
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    const initialStatus = await checkWindscribeStatus();
    if (connectionState(initialStatus) !== 'disconnected' && !stopped) {
      console.log('  Disconnecting the existing tunnel before starting this diagnostic.');
      await disconnect();
    }
    if (!stopped) {
      connectionRequested = true;
      const started = Date.now();
      await connect(location.name, protocol, port, options.connectTimeoutMs);
      if (!stopped) {
        const status = await waitForConnection(started, options.connectTimeoutMs, shouldStop);
        if (!stopped) {
          report.connected_at = new Date().toISOString();
          report.connected_status = diagnosticStatus(status);
          if (report.connected_status.port !== null && report.connected_status.port !== port) {
            report.outcome = 'unexpected_port';
          } else {
            console.log(`  Tunnel connected. Watching for ${report.observe_seconds}s without switching locations.`);
            report.outcome = await observeConnection(report, shouldStop);
          }
        }
      }
    }
    if (stopped) report.outcome = 'interrupted';
  } catch (err) {
    report.outcome = stopped ? 'interrupted' : connectionRequested ? 'connection_failed' : 'startup_failed';
    if (!stopped) report.failure = err.message;
  } finally {
    report.observation_ended_at = new Date().toISOString();
    if (connectionRequested && report.samples.at(-1)?.state !== 'disconnected') {
      const startedAt = new Date().toISOString();
      console.log('  Observation ended. The tester is now intentionally disconnecting.');
      try {
        await disconnect();
        report.cleanup = { intentional_disconnect_at: startedAt, confirmed: true };
      } catch (err) {
        report.cleanup = { intentional_disconnect_at: startedAt, confirmed: false, error: err.message };
      }
    }
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    const path = `diagnostics-${report.started_at.replace(/[:.]/g, '-')}.json`;
    writeJSON(report, path);
    console.log(`  Diagnostic report saved to ${path}`);
  }

  const messages = {
    stable: 'The tunnel stayed connected and both connectivity probes passed.',
    tunnel_interrupted: 'Windscribe left the Connected state before the tester requested a disconnect.',
    connectivity_probes_failed: 'Ping and HTTPS both failed while Windscribe still reported Connected.',
    probe_anomaly: 'The tunnel stayed connected in status samples, but a probe failed or the public IP changed.',
    status_incomplete: 'The CLI missed some status samples. Tunnel stability is inconclusive.',
    status_unavailable: 'The CLI did not report a recognizable tunnel state during observation.',
    unexpected_port: 'Windscribe reported a different port from the requested one.',
    interrupted: 'Diagnostic stopped by the user.',
  };
  console.log(`  Result: ${messages[report.outcome] ?? report.failure}`);
  if (report.cleanup?.confirmed === false) console.error(`  Cleanup: ${report.cleanup.error}`);
  if (report.outcome !== 'stable' || report.cleanup?.confirmed === false) {
    process.exitCode = report.outcome === 'interrupted' ? 130 : 1;
  }
}

// ─── Single test run ────────────────────────────────────────────────────────────

async function runSingleTest(location, protocol, port, idx, total, connectTimeoutMs) {
  const tag = `[${idx}/${total}]`;
  process.stdout.write(
    `${tag} Testing ${location.name} (${location.country_code}) via ${protocol}:${port} … `
  );

  const result = {
    timestamp:      new Date().toISOString(),
    location:       location.name,
    country_code:   location.country_code,
    continent:      location.continent,
    protocol,
    port,
    premium_only:   location.premium_only,
    success:        false,
    public_ip:      null,
    latency_ms:     null,
    connect_time_ms: null,
    status_details: null,
    error_message:  null,
  };

  try {
    const connectStart = Date.now();
    await connect(location.name, protocol, port, connectTimeoutMs);
    const status = await waitForConnection(connectStart, connectTimeoutMs);
    result.connect_time_ms = Date.now() - connectStart;
    result.status_details = status;
    const connectedPort = reportedPort(status);
    if (connectedPort !== null && connectedPort !== port) {
      throw new Error(`Windscribe connected on port ${connectedPort} instead of the requested port ${port}`);
    }

    // Let both probes finish before changing tunnels, even if one fails.
    const [ipProbe, latencyProbe] = await Promise.allSettled([fetchPublicIP(), measureLatency()]);
    if (ipProbe.status === 'rejected') throw ipProbe.reason;
    if (latencyProbe.status === 'rejected') throw latencyProbe.reason;
    const ip = ipProbe.value;
    const latency = latencyProbe.value;

    result.public_ip      = ip;
    result.latency_ms     = latency;
    result.success        = true;

    console.log(`OK`);
    console.log(`    ┌─────────────────────────────────────────────`);
    console.log(`    │ SUCCESS: ${location.name} (${location.country_code}) — ${location.continent}`);
    console.log(`    │ Protocol       : ${protocol}:${port}`);
    console.log(`    │ Public IP      : ${ip}`);
    console.log(`    │ Latency        : ${latency ?? '?'}ms`);
    console.log(`    │ Connect time   : ${result.connect_time_ms}ms`);
    if (status['IP'])              console.log(`    │ VPN IP         : ${status['IP']}`);
    if (status['Protocol'])        console.log(`    │ VPN Protocol   : ${status['Protocol']}`);
    if (status['Port'])            console.log(`    │ VPN Port       : ${status['Port']}`);
    if (status['Data usage'])      console.log(`    │ Data usage     : ${status['Data usage']}`);
    if (status['Connected since']) console.log(`    │ Connected since: ${status['Connected since']}`);
    // Log any other status fields not already shown
    const shown = new Set(['IP', 'Protocol', 'Port', 'Data usage', 'Connected since', 'Connect state']);
    for (const [k, v] of Object.entries(status)) {
      if (!shown.has(k)) console.log(`    │ ${k.padEnd(15)}: ${v}`);
    }
    console.log(`    └─────────────────────────────────────────────`);
  } catch (err) {
    result.error_message = (err.message ?? String(err)).split('\n')[0].trim();
    console.log(`FAIL — ${result.error_message}`);
  }

  return result;
}

// ─── Test with retries ──────────────────────────────────────────────────────────

async function testWithRetry(location, protocol, port, idx, total, connectTimeoutMs) {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (aborted) return null;

    if (attempt > 0) {
      console.log(
        `  ↳ Retry ${attempt}/${MAX_RETRIES} for ${location.name} via ${protocol}:${port}`
      );
      await sleep(2_000);
    }

    const result = await runSingleTest(location, protocol, port, idx, total, connectTimeoutMs);
    if (result.success || attempt === MAX_RETRIES) return result;
    await disconnect();
  }
  return null;
}

// ─── Output writers ─────────────────────────────────────────────────────────────

function writeJSON(data, path = 'results.json') {
  writeFileSync(path, JSON.stringify(data, null, 2), 'utf-8');
}

function writeCSV(data, path = 'results.csv') {
  const headers = [
    'timestamp', 'location', 'country_code', 'continent',
    'protocol', 'port', 'premium_only', 'success', 'public_ip',
    'latency_ms', 'connect_time_ms', 'error_message',
  ];

  const lines = [
    headers.join(','),
    ...data.map((row) => headers.map((h) => csvEscape(row[h])).join(',')),
  ];

  writeFileSync(path, lines.join('\n') + '\n', 'utf-8');
}

// ─── Summary ────────────────────────────────────────────────────────────────────

function printSummary(data, elapsed) {
  const total     = data.length;
  const successes = data.filter((r) => r.success);
  const failures  = total - successes.length;
  const rate      = total > 0 ? ((successes.length / total) * 100).toFixed(1) : '0.0';

  console.log('\n' + '═'.repeat(60));
  console.log('  SUMMARY');
  console.log('═'.repeat(60));
  console.log(`  Total tests      : ${total}`);
  console.log(`  Successful       : ${successes.length}`);
  console.log(`  Failed           : ${failures}`);
  console.log(`  Success rate     : ${rate}%`);
  console.log(`  Elapsed          : ${fmtDuration(elapsed)}`);

  if (successes.length > 0) {
    // fastest by protocol:port
    const byProtoPort = new Map();
    for (const r of successes) {
      if (r.latency_ms == null) continue;
      const key = `${r.protocol}:${r.port}`;
      const prev = byProtoPort.get(key);
      if (!prev || r.latency_ms < prev) byProtoPort.set(key, r.latency_ms);
    }
    if (byProtoPort.size > 0) {
      const sorted = [...byProtoPort.entries()].sort((a, b) => a[1] - b[1]);
      console.log(`  Fastest proto:port : ${sorted[0][0]} (${sorted[0][1]}ms)`);
    }

    // fastest by location
    const byLocation = new Map();
    for (const r of successes) {
      if (r.latency_ms == null) continue;
      const prev = byLocation.get(r.location);
      if (!prev || r.latency_ms < prev) byLocation.set(r.location, r.latency_ms);
    }
    if (byLocation.size > 0) {
      const sorted = [...byLocation.entries()].sort((a, b) => a[1] - b[1]);
      console.log(`  Fastest location : ${sorted[0][0]} (${sorted[0][1]}ms)`);
    }

    // average latency per protocol:port
    console.log('\n  Average latency by protocol:port:');
    const protoPortGroups = new Map();
    for (const r of successes) {
      if (r.latency_ms == null) continue;
      const key = `${r.protocol}:${r.port}`;
      if (!protoPortGroups.has(key)) protoPortGroups.set(key, []);
      protoPortGroups.get(key).push(r.latency_ms);
    }
    for (const [pp, vals] of [...protoPortGroups.entries()].sort((a, b) => {
      const avgA = a[1].reduce((s, v) => s + v, 0) / a[1].length;
      const avgB = b[1].reduce((s, v) => s + v, 0) / b[1].length;
      return avgA - avgB;
    })) {
      const avg = (vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(1);
      console.log(`    ${pp.padEnd(18)} ${avg}ms (${vals.length} tests)`);
    }

    // top 5 fastest locations
    if (byLocation.size > 1) {
      console.log('\n  Top 5 fastest locations:');
      const sorted = [...byLocation.entries()].sort((a, b) => a[1] - b[1]);
      for (const [loc, lat] of sorted.slice(0, 5)) {
        console.log(`    ${loc.padEnd(20)} ${lat}ms`);
      }
    }
  }

  console.log('\n' + '═'.repeat(60));
  console.log(`  Results saved to results.json and results.csv`);
  console.log('═'.repeat(60) + '\n');
}

// ─── Graceful shutdown ──────────────────────────────────────────────────────────

function setupSignalHandlers() {
  const shutdown = async (signal) => {
    if (aborted) return;
    aborted = true;
    console.log(`\n\n  Received ${signal} — shutting down gracefully …`);
    console.log('  Disconnecting VPN and saving partial results …\n');

    try {
      await disconnect();
    } catch (err) {
      console.error(`  ${err.message}`);
    }

    if (results.length > 0) {
      writeJSON(results);
      writeCSV(results);
      console.log(`  Saved ${results.length} partial result(s).\n`);
    }

    process.exit(0);
  };

  process.on('SIGINT',  () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// ─── Main ───────────────────────────────────────────────────────────────────────

async function checkWindscribeStatus() {
  try {
    const details = await getStatusDetails(15_000);
    if (!connectionState(details)) throw new Error('CLI did not report a connection state');
    return details;
  } catch (err) {
    const message = err.message.split('\n')[0];
    throw new Error(`Cannot read Windscribe status. Open the app and log in before running live tests. (${message})`);
  }
}

async function main() {
  const options = parseArgs();
  let locations = loadLocations(options.continents);
  if (options.freeOnly) locations = locations.filter((location) => !location.premium_only);
  if (locations.length === 0) throw new Error('No locations match the filters');

  if (options.manual || options.selectProtocols) await pickTargets(options, locations);
  if (options.locations) {
    const names = new Set(resolveNames(options.locations, locations.map((location) => location.name), 'location'));
    locations = locations.filter((location) => names.has(location.name));
  }
  const availablePairs = pairsFor(options.protocols);
  if (options.ports) checkPorts(options.ports, availablePairs);
  let protocolPorts = availablePairs.filter(([, port]) => !options.ports || options.ports.includes(port));
  const filtered = options.protocols || options.ports || options.locations || options.continents || options.freeOnly;
  if (options.diagnose && (locations.length !== 1 || protocolPorts.length !== 1)) {
    throw new Error('Diagnostics require one location and one protocol/port combination. Use --manual --diagnose to choose them.');
  }
  let initialStatus;
  let portSource = 'local catalog';
  if (!options.dryRun && !options.diagnose && !options.manual && !options.selectProtocols && !filtered) {
    initialStatus = await checkWindscribeStatus();
    const discovered = await discoverProtocolPorts();
    if (discovered) {
      protocolPorts = discovered;
      portSource = 'Windscribe CLI';
    } else {
      console.log('  Windscribe could not list ports. Using the local catalog.');
    }
  }

  console.log('═'.repeat(60));
  console.log('  Windscribe VPN Tester');
  console.log('═'.repeat(60));
  const freeCount = locations.filter((location) => !location.premium_only).length;
  const totalTests = locations.length * protocolPorts.length;
  const mode = options.diagnose ? 'Connection diagnostics' : options.manual ? 'Manual' : filtered ? 'Filtered' : 'Automatic';
  console.log(`  Mode          : ${mode}`);
  console.log(`  Locations     : ${locations.length} (${freeCount} free, ${locations.length - freeCount} premium)`);
  if (options.locations || options.dryRun) console.log(`  ${locations.map((location) => location.name).join(', ')}`);
  console.log(`  Protocol ports: ${protocolPorts.length} combinations (${portSource})`);
  console.log(portsByProtocol(protocolPorts));
  console.log(`  Total tests   : ${totalTests}`);
  if (options.diagnose) console.log(`  Observe for   : ${options.observeSeconds ?? 60}s`);
  console.log(`  Connect limit : ${options.connectTimeoutMs / 1000}s\n`);
  if (options.dryRun) {
    console.log('  Preview only. No VPN commands were run and no reports were written.');
    return;
  }

  if (options.diagnose) {
    await runDiagnostics(locations[0], protocolPorts[0], options);
    return;
  }

  initialStatus ??= await checkWindscribeStatus();
  console.log('  CLI check     : OK');

  // ── Ensure we start disconnected ──
  setupSignalHandlers();
  if (connectionState(initialStatus) !== 'disconnected') await disconnect();
  console.log('  Disconnected  : OK (clean slate)');

  console.log('─'.repeat(60) + '\n');

  // ── Build test queue (all protocol:port combos per location, then next location) ──
  const queue = [];
  for (const location of locations) {
    for (const [protocol, port] of protocolPorts) {
      queue.push({ location, protocol, port });
    }
  }

  // ── Run tests ──
  const limit   = pLimit(CONCURRENCY);
  const started = Date.now();
  let disconnectError;

  const tasks = queue.map(({ location, protocol, port }, i) =>
    limit(async () => {
      if (aborted || disconnectError) return;

      const idx = i + 1;
      const result = await testWithRetry(location, protocol, port, idx, totalTests, options.connectTimeoutMs);

      if (result) {
        results.push(result);
        try {
          await disconnect();
        } catch (err) {
          disconnectError = err;
        }

        // incremental save every 10 tests
        if (results.length % 10 === 0) {
          writeJSON(results);
          writeCSV(results);
          const remaining = totalTests - results.length;
          if (remaining > 0 && !disconnectError && !aborted) {
            const estimatedMs = (Date.now() - started) / results.length * remaining;
            console.log(`  Saved ${results.length}/${totalTests} results · estimated time remaining ${fmtDuration(estimatedMs)}`);
          }
        }
      }
    })
  );

  await Promise.all(tasks);

  const elapsed = Date.now() - started;

  // ── Save final results ──
  writeJSON(results);
  writeCSV(results);

  // ── Print summary ──
  printSummary(results, elapsed);
  if (disconnectError) throw disconnectError;
}

// ─── Entry point ────────────────────────────────────────────────────────────────

main().catch((err) => {
  console.error('\nFatal error:', err.message ?? err);
  process.exitCode = 1;
});
