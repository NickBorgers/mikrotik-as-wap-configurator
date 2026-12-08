/**
 * CAPsMAN controller-side discovery of CAP radio interfaces, and waiting for
 * CAPs to (re)join.
 *
 * Kept free of SSH so the parsing, naming and wait logic can be unit tested
 * against output captured from a real controller (RouterOS 7.21, wifi-qcom).
 *
 * Why identity comes from the `cap=` field and not from the interface name:
 * a CAP that joins a controller without a matching interface gets the
 * controller's default names, `cap-wifi1` / `cap-wifi2`, not
 * `<identity>-2g` / `<identity>-5g`. Discovery used to keep only names ending
 * in -2g/-5g, so a freshly joined CAP was never found, never renamed and
 * never configured. The `cap=<identity>@<base-mac>%<iface>` field is present
 * on every CAP-operated master interface whatever it is called.
 */

const { q, IDENTIFIER } = require('./routeros-args');
const { execStrict } = require('./ssh-client');

/**
 * Terse/detail output lines that start a record (index, then flags/fields).
 * @param {string} output
 * @returns {string[]}
 */
function recordLines(output) {
  return String(output || '').split(/\r?\n/).filter(line => /^\s*\d+\s/.test(line));
}

/**
 * Split `print detail` output (records span several lines) into one string
 * per record.
 * @param {string} output
 * @returns {string[]}
 */
function detailRecords(output) {
  return String(output || '')
    .split(/\r?\n(?=\s*\d+\s)/)
    .filter(entry => /^\s*\d+\s/.test(entry));
}

/**
 * Read one field from a RouterOS record. Handles quoted values with spaces.
 * The leading-whitespace anchor keeps `cap=` from matching `default-cap=`.
 *
 * @param {string} record
 * @param {string} key
 * @returns {string|null}
 */
function field(record, key) {
  const re = new RegExp(`(?:^|\\s)${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=("(?:[^"\\\\]|\\\\.)*"|\\S*)`);
  const m = String(record || '').match(re);
  if (!m) return null;
  let v = m[1];
  if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
  return v;
}

/**
 * Parse a `cap=` value: `outdoor-wap-front@04:F4:1C:07:8F:C0%*788`.
 * @param {string|null} value
 * @returns {{identity: string, mac: string|null}|null}
 */
function parseCapField(value) {
  if (!value) return null;
  const m = value.match(/^(.*)@([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})(?:%.*)?$/);
  if (m && m[1]) return { identity: m[1], mac: m[2].toUpperCase() };
  const at = value.lastIndexOf('@');
  if (at > 0) return { identity: value.slice(0, at), mac: null };
  return { identity: value, mac: null };
}

/**
 * Find CAP-operated master radio interfaces in `/interface wifi print terse`.
 *
 * A master has a `cap=` field. Virtuals carry `master-interface=` instead and
 * are skipped. The controller's own radios (wifi1, wifi2, default-name=) are
 * skipped. As a fallback, a record without `cap=` whose name ends in -2g/-5g
 * and is not a virtual is still returned (identity from the name), which is
 * what discovery did before, so a disconnected CAP's configured interface is
 * not lost.
 *
 * @param {string} output
 * @returns {Array<{name: string, identity: string, capMac: string|null}>}
 */
function parseCapInterfaces(output) {
  const result = [];
  for (const line of recordLines(output)) {
    const name = field(line, 'name');
    if (!name) continue;
    if (field(line, 'master-interface')) continue;

    const cap = parseCapField(field(line, 'cap'));
    if (cap) {
      result.push({ name, identity: cap.identity, capMac: cap.mac });
      continue;
    }

    if (field(line, 'default-name') || /^wifi\d/.test(name)) continue;
    if (/-(2g|5g)$/.test(name)) {
      result.push({ name, identity: name.replace(/-(2g|5g)$/, ''), capMac: null });
    }
  }
  return result;
}

/**
 * All interface names in `/interface wifi print terse`, for collision checks.
 * @param {string} output
 * @returns {Set<string>}
 */
function allInterfaceNames(output) {
  const names = new Set();
  for (const line of recordLines(output)) {
    const name = field(line, 'name');
    if (name) names.add(name);
  }
  return names;
}

/**
 * Map interface name -> band from `/interface wifi radio print detail` (or
 * terse). The radio's supported `bands` is hardware truth.
 * @param {string} output
 * @returns {Map<string, string>}
 */
function parseRadioBands(output) {
  const map = new Map();
  for (const entry of detailRecords(output)) {
    const iface = field(entry, 'interface');
    const bands = (field(entry, 'bands') || '').toLowerCase();
    if (!iface || !bands) continue;
    if (bands.includes('2ghz')) map.set(iface, '2.4GHz');
    else if (bands.includes('5ghz')) map.set(iface, '5GHz');
  }
  return map;
}

/**
 * Count radios per CAP identity from radio output (`cap=` field).
 * @param {string} output
 * @returns {Map<string, number>}
 */
function radioCountByIdentity(output) {
  const counts = new Map();
  for (const entry of detailRecords(output)) {
    const cap = parseCapField(field(entry, 'cap'));
    if (!cap) continue;
    counts.set(cap.identity, (counts.get(cap.identity) || 0) + 1);
  }
  return counts;
}

/**
 * Fallback band guess from the interface name when radio info is missing.
 * `-2g`/`-5g` suffix, or `cap-wifiN`/`wifiN` where wifi1 is 2.4GHz unless the
 * board has swapped radios (cAP ax: wifi1 is 5GHz).
 *
 * @param {string} name
 * @param {boolean} swapped - board has swapped radios
 * @returns {string|null}
 */
function bandFromName(name, swapped = false) {
  // A -2g/-5g name was given by this tool from the radio's real band, so it
  // is already band-correct. The board-type swap describes the CAP's PHYSICAL
  // numbering (cAP ax wifi1=5GHz) and applies only to default wifiN names.
  // Applying it to -2g/-5g flipped a correctly named cAP ax whenever its
  // radio entry was briefly missing (seen live on managed-wap-north).
  if (/-2g$/.test(name)) return '2.4GHz';
  if (/-5g$/.test(name)) return '5GHz';
  const m = name.match(/wifi(\d+)$/);
  if (!m || (m[1] !== '1' && m[1] !== '2')) return null;
  const band = m[1] === '1' ? '2.4GHz' : '5GHz';
  if (swapped) return band === '2.4GHz' ? '5GHz' : '2.4GHz';
  return band;
}

/**
 * The name a CAP interface should have on the controller.
 * @param {string} identity
 * @param {string} band
 * @returns {string}
 */
function desiredCapInterfaceName(identity, band) {
  return `${identity}-${band === '2.4GHz' ? '2g' : '5g'}`;
}

/**
 * Plan the renames that give every CAP interface its `<identity>-2g/-5g` name.
 *
 * Pure: returns the commands' shape, runs nothing. Renames whose target is
 * currently held by another interface in the plan (a swapped pair) go via a
 * temporary name. A target held by an interface NOT being renamed (a stale
 * interface, or two CAPs sharing an identity) is a conflict: that interface
 * keeps its current name and is still configured under it.
 *
 * @param {Array<{name: string, identity: string, band: string}>} interfaces
 * @param {Set<string>|string[]} existingNames - every wifi interface name on the controller
 * @returns {{steps: Array<{from: string, to: string}>,
 *            interfaces: Array<{name: string, identity: string, band: string, from: string}>,
 *            conflicts: string[]}}
 */
function planCapRenames(interfaces, existingNames) {
  const existing = new Set(existingNames);
  const conflicts = [];
  const claimed = new Set();
  const moves = [];
  const planned = [];

  for (const iface of interfaces) {
    const target = desiredCapInterfaceName(iface.identity, iface.band);
    const entry = { ...iface, from: iface.name };
    planned.push(entry);
    if (target === iface.name) {
      claimed.add(target);
      continue;
    }
    if (!IDENTIFIER.test(target)) {
      conflicts.push(`${iface.name}: cannot rename to ${JSON.stringify(target)} (not a safe interface name)`);
      continue;
    }
    moves.push({ entry, target });
  }

  // Interfaces that stay put own their names. A mover may take a name only
  // if no one else claims it and it is free, or is held by another mover.
  const movingFrom = new Set(moves.map(m => m.entry.name));
  const accepted = [];
  for (const move of moves) {
    const { entry, target } = move;
    if (claimed.has(target)) {
      conflicts.push(`${entry.name}: ${target} is already used by another CAP interface (duplicate identity or band?)`);
      continue;
    }
    if (existing.has(target) && !movingFrom.has(target)) {
      conflicts.push(`${entry.name}: ${target} already exists on the controller (stale interface?) - keeping ${entry.name}`);
      continue;
    }
    claimed.add(target);
    accepted.push(move);
  }

  // A rejected mover keeps its name; if an accepted mover wanted that name it
  // must back off too. Repeat until stable (chains are short).
  let changed = true;
  while (changed) {
    changed = false;
    const acceptedFrom = new Set(accepted.map(m => m.entry.name));
    for (let i = accepted.length - 1; i >= 0; i--) {
      const { entry, target } = accepted[i];
      if (movingFrom.has(target) && !acceptedFrom.has(target)) {
        conflicts.push(`${entry.name}: ${target} is held by an interface that could not be renamed - keeping ${entry.name}`);
        accepted.splice(i, 1);
        changed = true;
      }
    }
  }

  const acceptedFrom = new Set(accepted.map(m => m.entry.name));
  const used = new Set([...existing, ...accepted.map(m => m.target)]);
  const direct = [];
  const viaTemp = [];
  for (const move of accepted) {
    if (acceptedFrom.has(move.target)) viaTemp.push(move);
    else direct.push(move);
  }

  const steps = [];
  const second = [];
  for (const move of viaTemp) {
    let temp = `${move.target}-renaming`;
    for (let n = 2; used.has(temp); n++) temp = `${move.target}-renaming${n}`;
    used.add(temp);
    steps.push({ from: move.entry.name, to: temp });
    second.push({ from: temp, to: move.target });
  }
  steps.push(...second);
  for (const move of direct) steps.push({ from: move.entry.name, to: move.target });

  for (const move of accepted) move.entry.name = move.target;
  return { steps, interfaces: planned, conflicts };
}

/**
 * Run a rename plan. A failed step leaves that interface (and only it) under
 * whatever name it actually has, so callers configure the real name.
 *
 * @param {{exec: Function}} mt
 * @param {string} wifiPath
 * @param {ReturnType<typeof planCapRenames>} plan
 * @param {Function} [log]
 * @returns {Promise<Array<{name: string, identity: string, band: string}>>}
 */
async function executeCapRenames(mt, wifiPath, plan, log = console.log) {
  const actual = new Map(); // original name -> current name
  for (const i of plan.interfaces) actual.set(i.from, i.from);
  const originOf = name => {
    for (const [orig, cur] of actual) if (cur === name) return orig;
    return null;
  };
  const failed = new Set();

  for (const step of plan.steps) {
    const orig = originOf(step.from);
    if (orig === null || failed.has(orig)) continue;
    try {
      // execStrict: RouterOS reports "failure: already have such name" with
      // exit status 0, which plain exec() would count as success.
      await execStrict(mt, `${wifiPath} set [find name=${q(step.from)}] name=${q(step.to)}`);
      actual.set(orig, step.to);
      log(`  ✓ ${step.from} → ${step.to}`);
    } catch (e) {
      failed.add(orig);
      log(`  ⚠️  Rename ${step.from} → ${step.to} failed: ${e.message}`);
    }
  }

  return plan.interfaces.map(i => ({ name: actual.get(i.from), identity: i.identity, band: i.band }));
}

/**
 * The identity a CAP will report to CAPsMAN: explicit `identity`, else the
 * first label of an FQDN host. An IP host gives null (the identity is not
 * known from config, so nothing can be waited for or matched by name).
 *
 * @param {{identity?: string, host?: string, device?: {host?: string}}} cap
 * @returns {string|null}
 */
function capIdentityOf(cap) {
  if (!cap) return null;
  if (cap.identity) return cap.identity;
  const host = cap.host || (cap.device && cap.device.host) || '';
  if (!host || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return null;
  return host.split('.')[0] || null;
}

/**
 * Parse `/interface wifi capsman remote-cap print detail`.
 * @param {string} output
 * @returns {Array<{identity: string, state: string|null, board: string|null, mac: string|null}>}
 */
function parseRemoteCaps(output) {
  const caps = [];
  for (const entry of detailRecords(output)) {
    const identity = field(entry, 'identity');
    if (!identity) continue;
    caps.push({
      identity,
      state: field(entry, 'state'),
      board: field(entry, 'board-name') || field(entry, 'board'),
      mac: (field(entry, 'base-mac') || '').toUpperCase() || null
    });
  }
  return caps;
}

/**
 * Which expected CAPs are not ready yet. Ready means: in remote-cap with
 * state Ok, AND every radio the controller lists for it has a master
 * interface (at least one), so Phase 2.5 can configure it.
 *
 * @param {{remoteCaps: string, interfaces: string, radios: string}} outputs
 * @param {string[]} identities - CAP identities expected to be connected
 * @returns {Array<{identity: string, reason: string}>} - empty when all ready
 */
function capsNotReady(outputs, identities) {
  const remote = parseRemoteCaps(outputs.remoteCaps);
  const ifaces = parseCapInterfaces(outputs.interfaces).filter(i => i.capMac !== null);
  const radios = radioCountByIdentity(outputs.radios);
  const radioBands = parseRadioBands(outputs.radios);
  const missing = [];

  for (const identity of identities) {
    const entries = remote.filter(r => r.identity === identity);
    if (entries.length === 0) {
      missing.push({ identity, reason: 'not in remote-cap (not connected to CAPsMAN)' });
      continue;
    }
    if (!entries.some(r => (r.state || '').toLowerCase() === 'ok')) {
      missing.push({ identity, reason: `remote-cap state is ${entries.map(r => r.state || 'unknown').join('/')}, not Ok` });
      continue;
    }
    const mine = ifaces.filter(i => i.identity === identity);
    const need = Math.max(1, radios.get(identity) || 0);
    if (mine.length < need) {
      missing.push({ identity, reason: `${mine.length}/${need} radio interface(s) on the controller` });
      continue;
    }
    // Interfaces can be listed before their radio entries. Discovery needs
    // the radio's band; without it a band would be guessed from the name.
    const noBand = mine.filter(i => !radioBands.has(i.name)).map(i => i.name);
    if (noBand.length > 0) {
      missing.push({ identity, reason: `no radio band reported yet for ${noBand.join(', ')}` });
    }
  }
  return missing;
}

/**
 * Poll the controller until every expected CAP is ready (see capsNotReady),
 * or the timeout passes.
 *
 * @param {{exec: Function}} mt - connected controller session
 * @param {string[]} identities
 * @param {Object} [opts]
 * @param {number} [opts.timeoutMs=120000]
 * @param {number} [opts.intervalMs=3000]
 * @param {string} [opts.wifiPath='/interface/wifi']
 * @param {string} [opts.capsmanPath='/interface/wifi/capsman']
 * @param {Function} [opts.sleep] - injectable for tests
 * @param {Function} [opts.now] - injectable for tests
 * @param {Function} [opts.log]
 * @returns {Promise<{ready: boolean, missing: Array<{identity: string, reason: string}>, elapsedMs: number}>}
 */
async function waitForCaps(mt, identities, opts = {}) {
  const {
    timeoutMs = 120000,
    intervalMs = 3000,
    wifiPath = '/interface/wifi',
    capsmanPath = '/interface/wifi/capsman',
    sleep = ms => new Promise(r => setTimeout(r, ms)),
    now = () => Date.now(),
    log = console.log
  } = opts;

  const start = now();
  let missing = identities.map(identity => ({ identity, reason: 'not checked yet' }));
  let lastSummary = '';

  if (identities.length === 0) return { ready: true, missing: [], elapsedMs: 0 };

  for (;;) {
    try {
      const [remoteCaps, interfaces, radios] = [
        await mt.exec(`${capsmanPath}/remote-cap print detail without-paging`),
        await mt.exec(`${wifiPath} print terse without-paging`),
        await mt.exec(`${wifiPath}/radio print detail without-paging`)
      ];
      missing = capsNotReady({ remoteCaps, interfaces, radios }, identities);
    } catch (e) {
      missing = identities.map(identity => ({ identity, reason: `controller query failed: ${e.message}` }));
    }

    const elapsedMs = now() - start;
    if (missing.length === 0) {
      log(`✓ All ${identities.length} CAP(s) connected with radio interfaces (${Math.round(elapsedMs / 1000)}s)`);
      return { ready: true, missing, elapsedMs };
    }
    if (elapsedMs >= timeoutMs) {
      return { ready: false, missing, elapsedMs };
    }

    const summary = missing.map(m => m.identity).join(', ');
    if (summary !== lastSummary) {
      log(`  ... waiting for ${missing.length}/${identities.length} CAP(s): ${summary}`);
      lastSummary = summary;
    }
    await sleep(Math.min(intervalMs, Math.max(0, timeoutMs - elapsedMs)));
  }
}

/**
 * Space out moments that drop a CAP's radios (CAP-mode restart, capsman-vlan
 * recreate) when CAPs are configured concurrently, so most APs stay up.
 *
 * Each turn() resolves at least `ms` after the previous one was granted. The
 * slot is reserved synchronously, so concurrent callers cannot share one.
 *
 * @param {number} ms - minimum gap between turns
 * @param {Object} [opts] - injectable sleep/now for tests
 * @returns {{turn: () => Promise<void>}}
 */
function createStaggerGate(ms, opts = {}) {
  const {
    sleep = d => new Promise(r => setTimeout(r, d)),
    now = () => Date.now()
  } = opts;
  let last = null;
  return {
    async turn() {
      const t = now();
      const slot = last === null ? t : Math.max(t, last + ms);
      last = slot;
      if (slot > t) await sleep(slot - t);
    }
  };
}

/**
 * Is this CAP connected to a CAPsMAN controller right now?
 * Reads `/interface wifi cap print`. The address must be on the SAME line:
 * when it is empty, the next line ("current-caps-man-identity:") follows.
 *
 * @param {string} output
 * @returns {boolean}
 */
function capConnected(output) {
  const m = String(output || '').match(/current-caps-man-address:[ \t]*(\S*)/);
  return !!(m && m[1]);
}

module.exports = {
  createStaggerGate,
  capConnected,
  field,
  parseCapField,
  parseCapInterfaces,
  allInterfaceNames,
  parseRadioBands,
  radioCountByIdentity,
  bandFromName,
  desiredCapInterfaceName,
  planCapRenames,
  executeCapRenames,
  capIdentityOf,
  parseRemoteCaps,
  capsNotReady,
  waitForCaps
};
