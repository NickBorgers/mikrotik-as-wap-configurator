#!/usr/bin/env node
/**
 * Regression tests for CAPsMAN controller-side CAP discovery, naming, and the
 * wait for CAPs to join.
 *
 * Fixtures are real output from a CAPsMAN controller (cAP ax, RouterOS 7.21,
 * wifi-qcom) with one freshly joined CAP (outdoor-wap-front, wAP ax). Its
 * controller interfaces were the default `cap-wifi1` / `cap-wifi2`, which the
 * old name-pattern discovery (-2g/-5g only) never found.
 */

const assert = require('assert');
const {
  field, parseCapField, parseCapInterfaces, allInterfaceNames, parseRadioBands,
  radioCountByIdentity, bandFromName, planCapRenames, executeCapRenames,
  capIdentityOf, parseRemoteCaps, capsNotReady, waitForCaps,
  createStaggerGate, capConnected
} = require('../lib/cap-discovery');
const { discoverCapInterfaces, ensureWifiInterfaceUp } = require('../lib/wifi-config');
const { capCertificateArg } = require('../lib/capsman');
const { prefixLines, withLogPrefix } = require('../apply-multiple-devices');

let passed = 0, failed = 0;
const pending = [];
function test(name, fn) {
  const run = async () => {
    try { await fn(); console.log(`  ✓ ${name}`); passed++; }
    catch (e) { console.log(`  ✗ ${name}\n      ${e.stack.split('\n').slice(0, 3).join('\n      ')}`); failed++; }
  };
  pending.push(run);
}
function section(title) { pending.push(async () => console.log(`\n=== ${title} ===`)); }
const quiet = () => {};

// `/interface wifi print terse without-paging` (trimmed: passphrases are not
// printed by terse; long config fields shortened).
const WIFI_TERSE = [
  ' 0 MBX comment=operated by CAP 04:F4:1C:07:8F:C0%capsman-vlan cap=outdoor-wap-front@04:F4:1C:07:8F:C0%*788 name=cap-wifi1 mac-address=04:F4:1C:07:8F:C2 arp-timeout=auto radio-mac=04:F4:1C:07:8F:C2',
  ' 1 MBX comment=operated by CAP 04:F4:1C:07:8F:C0%capsman-vlan cap=outdoor-wap-front@04:F4:1C:07:8F:C0%*788 name=cap-wifi2 mac-address=04:F4:1C:07:8F:C3 arp-timeout=auto radio-mac=04:F4:1C:07:8F:C3',
  ' 2 MB  comment=operated by CAP 04:F4:1C:93:F6:3C%capsman-vlan, traffic processing on CAP cap=managed-wap-north@04:F4:1C:93:F6:3C%*788 name=managed-wap-north-2g mac-address=04:F4:1C:93:F6:3F arp-timeout=auto radio-mac=04:F4:1C:93:F6:3F configuration.ssid=PartlyPrimary channel.frequency=2437',
  ' 3  B  comment=operated by CAP 04:F4:1C:93:F6:3C%capsman-vlan, traffic processing on CAP name=managed-wap-north-2g-ssid2 mac-address=06:F4:1C:93:F6:3F arp-timeout=auto master-interface=managed-wap-north-2g configuration.ssid=PartlySonos',
  ' 6 MB  comment=operated by CAP 04:F4:1C:93:F6:3C%capsman-vlan, traffic processing on CAP cap=managed-wap-north@04:F4:1C:93:F6:3C%*788 name=managed-wap-north-5g mac-address=04:F4:1C:93:F6:3E arp-timeout=auto radio-mac=04:F4:1C:93:F6:3E configuration.ssid=PartlyPrimary',
  '25 MBR comment=no connection to CAPsMAN, managed locally default-name=wifi1 name=wifi1 l2mtu=1560 mac-address=04:F4:1C:93:F5:E4 arp-timeout=auto radio-mac=04:F4:1C:93:F5:E4 configuration.ssid=PartlyPrimary',
  '26  BR name=wifi1-ssid2 l2mtu=1560 mac-address=06:F4:1C:93:F5:E4 arp-timeout=auto master-interface=wifi1 configuration.ssid=PartlySonos',
  '28 MBR comment=no connection to CAPsMAN, managed locally default-name=wifi2 name=wifi2 l2mtu=1560 mac-address=04:F4:1C:93:F5:E5 arp-timeout=auto radio-mac=04:F4:1C:93:F5:E5'
].join('\n');

// `/interface wifi radio print detail without-paging` (channel lists cut).
const RADIO_DETAIL = `Flags: L - local
 0 L radio-mac=04:F4:1C:93:F5:E4 tx-chains=0,1 rx-chains=0,1
     bands=5ghz-a:20mhz,5ghz-n:20mhz,20/40mhz,5ghz-ac:20mhz,20/40mhz,
      20/40/80mhz,5ghz-ax:20mhz,20/40mhz,20/40/80mhz
     hw-type="QCA6018"
     interface=wifi1 current-country=United States
 1 L radio-mac=04:F4:1C:93:F5:E5 tx-chains=0,1 rx-chains=0,1
     bands=2ghz-g:20mhz,2ghz-n:20mhz,20/40mhz,2ghz-ax:20mhz,20/40mhz
     interface=wifi2 current-country=United States
 2   cap="outdoor-wap-front@04:F4:1C:07:8F:C0%*788" radio-mac=04:F4:1C:07:8F:C3
     tx-chains=0,1 rx-chains=0,1
     bands=5ghz-a:20mhz,5ghz-n:20mhz,20/40mhz,5ghz-ac:20mhz,20/40mhz,
      20/40/80mhz,20/40/80/160mhz,5ghz-ax:20mhz,20/40mhz,20/40/80mhz,
      20/40/80/160mhz
     hw-type="QCN6122"
     interface=cap-wifi2

 3   cap="outdoor-wap-front@04:F4:1C:07:8F:C0%*788" radio-mac=04:F4:1C:07:8F:C2
     tx-chains=0,1 rx-chains=0,1
     bands=2ghz-g:20mhz,2ghz-n:20mhz,20/40mhz,2ghz-ax:20mhz,20/40mhz
     hw-type="QCA5018"
     interface=cap-wifi1

 4   cap="managed-wap-north@04:F4:1C:93:F6:3C%*788" radio-mac=04:F4:1C:93:F6:3E
     bands=5ghz-a:20mhz,5ghz-ax:20mhz,20/40mhz,20/40/80mhz
     interface=managed-wap-north-5g
 5   cap="managed-wap-north@04:F4:1C:93:F6:3C%*788" radio-mac=04:F4:1C:93:F6:3F
     bands=2ghz-g:20mhz,2ghz-ax:20mhz,20/40mhz
     interface=managed-wap-north-2g
`;

// `/interface wifi capsman remote-cap print detail without-paging`
const REMOTE_CAPS = ` 0 address=04:F4:1C:07:8F:C0%capsman-vlan identity="outdoor-wap-front"
   board-name="wAPG-5HaxD2HaxD" serial="HJG0AGRMB5B" version="7.21"
   base-mac=04:F4:1C:07:8F:C0 common-name="CAP-04F41C078FC0" state="Ok"
   connected-time=2m43s uptime=16m36s

 1 address=04:F4:1C:93:F6:3C%capsman-vlan identity="managed-wap-north"
   board-name="cAPGi-5HaxD2HaxD" serial="HK60ASJ3CQX" version="7.21"
   base-mac=04:F4:1C:93:F6:3C common-name="CAP-04F41C93F63C" state="Ok"
   connected-time=2m21s uptime=12h6m20s
`;

section('Parsing controller output');
test('cap= field gives identity and base MAC', () => {
  assert.deepStrictEqual(parseCapField('outdoor-wap-front@04:F4:1C:07:8F:C0%*788'),
    { identity: 'outdoor-wap-front', mac: '04:F4:1C:07:8F:C0' });
  assert.strictEqual(parseCapField(null), null);
});
test('field() does not confuse name= with default-name=', () => {
  assert.strictEqual(field('25 MBR default-name=wifi1 name=wifi9', 'name'), 'wifi9');
  assert.strictEqual(field(' 2   cap="a b@04:F4:1C:07:8F:C0%*1" x=1', 'cap'), 'a b@04:F4:1C:07:8F:C0%*1');
});
test('a freshly joined CAP named cap-wifiN IS discovered (the bug)', () => {
  const caps = parseCapInterfaces(WIFI_TERSE);
  const front = caps.filter(c => c.identity === 'outdoor-wap-front').map(c => c.name);
  assert.deepStrictEqual(front, ['cap-wifi1', 'cap-wifi2']);
});
test('virtuals and the controller\'s own radios are not CAP masters', () => {
  const names = parseCapInterfaces(WIFI_TERSE).map(c => c.name);
  assert.deepStrictEqual(names, ['cap-wifi1', 'cap-wifi2', 'managed-wap-north-2g', 'managed-wap-north-5g']);
});
test('an -2g/-5g interface without cap= (CAP offline) is still found by name', () => {
  const caps = parseCapInterfaces(' 9 MBI name=shed-wap-2g radio-mac=04:F4:1C:07:A7:64\n10  BI name=shed-wap-2g-ssid2 master-interface=shed-wap-2g');
  assert.deepStrictEqual(caps, [{ name: 'shed-wap-2g', identity: 'shed-wap', capMac: null }]);
});
test('radio bands map interface to band from hardware', () => {
  const bands = parseRadioBands(RADIO_DETAIL);
  assert.strictEqual(bands.get('cap-wifi1'), '2.4GHz');
  assert.strictEqual(bands.get('cap-wifi2'), '5GHz');
  assert.strictEqual(bands.get('wifi1'), '5GHz');
  assert.strictEqual(bands.get('managed-wap-north-2g'), '2.4GHz');
});
test('radios are counted per CAP identity', () => {
  const counts = radioCountByIdentity(RADIO_DETAIL);
  assert.strictEqual(counts.get('outdoor-wap-front'), 2);
  assert.strictEqual(counts.get('managed-wap-north'), 2);
  assert.strictEqual(counts.has('wifi1'), false);
});
test('band fallback from name handles cap-wifiN and swapped boards', () => {
  assert.strictEqual(bandFromName('cap-wifi1'), '2.4GHz');
  assert.strictEqual(bandFromName('cap-wifi2'), '5GHz');
  assert.strictEqual(bandFromName('cap-wifi1', true), '5GHz');
  assert.strictEqual(bandFromName('x-5g'), '5GHz');
  assert.strictEqual(bandFromName('cap-wifi3'), null);
});
test('remote-cap parsing reads identity, state, board', () => {
  const caps = parseRemoteCaps(REMOTE_CAPS);
  assert.deepStrictEqual(caps.map(c => [c.identity, c.state, c.board]), [
    ['outdoor-wap-front', 'Ok', 'wAPG-5HaxD2HaxD'],
    ['managed-wap-north', 'Ok', 'cAPGi-5HaxD2HaxD']
  ]);
});
test('identity from config: explicit, FQDN label, never an IP octet', () => {
  assert.strictEqual(capIdentityOf({ identity: 'x', device: { host: '10.0.0.1' } }), 'x');
  assert.strictEqual(capIdentityOf({ device: { host: 'shed-wap.example.net' } }), 'shed-wap');
  assert.strictEqual(capIdentityOf({ host: '10.212.254.14' }), null);
});

section('Naming plan');
test('cap-wifiN is renamed straight to <identity>-2g/-5g', () => {
  const plan = planCapRenames([
    { name: 'cap-wifi1', identity: 'outdoor-wap-front', band: '2.4GHz' },
    { name: 'cap-wifi2', identity: 'outdoor-wap-front', band: '5GHz' }
  ], allInterfaceNames(WIFI_TERSE));
  assert.deepStrictEqual(plan.steps, [
    { from: 'cap-wifi1', to: 'outdoor-wap-front-2g' },
    { from: 'cap-wifi2', to: 'outdoor-wap-front-5g' }
  ]);
  assert.deepStrictEqual(plan.conflicts, []);
  assert.deepStrictEqual(plan.interfaces.map(i => i.name), ['outdoor-wap-front-2g', 'outdoor-wap-front-5g']);
});
test('correctly named interfaces need no steps', () => {
  const plan = planCapRenames([
    { name: 'managed-wap-north-2g', identity: 'managed-wap-north', band: '2.4GHz' },
    { name: 'managed-wap-north-5g', identity: 'managed-wap-north', band: '5GHz' }
  ], allInterfaceNames(WIFI_TERSE));
  assert.deepStrictEqual(plan.steps, []);
});
test('a swapped -2g/-5g pair goes through temporary names', () => {
  const plan = planCapRenames([
    { name: 'c-2g', identity: 'c', band: '5GHz' },
    { name: 'c-5g', identity: 'c', band: '2.4GHz' }
  ], ['c-2g', 'c-5g']);
  assert.deepStrictEqual(plan.steps, [
    { from: 'c-2g', to: 'c-5g-renaming' },
    { from: 'c-5g', to: 'c-2g-renaming' },
    { from: 'c-5g-renaming', to: 'c-5g' },
    { from: 'c-2g-renaming', to: 'c-2g' }
  ]);
  assert.deepStrictEqual(plan.conflicts, []);
});
test('a stale interface holding the target name is a conflict, not a clobber', () => {
  const plan = planCapRenames([
    { name: 'cap-wifi1', identity: 'front', band: '2.4GHz' },
    { name: 'cap-wifi2', identity: 'front', band: '5GHz' }
  ], ['cap-wifi1', 'cap-wifi2', 'front-2g']);
  assert.deepStrictEqual(plan.steps, [{ from: 'cap-wifi2', to: 'front-5g' }]);
  assert.strictEqual(plan.conflicts.length, 1);
  assert.match(plan.conflicts[0], /front-2g already exists/);
  // Kept under its current name, identity still known so it is configured.
  assert.deepStrictEqual(plan.interfaces[0], { name: 'cap-wifi1', identity: 'front', band: '2.4GHz', from: 'cap-wifi1' });
});
test('two radios detected as the same band do not both get one name', () => {
  const plan = planCapRenames([
    { name: 'cap-wifi1', identity: 'f', band: '5GHz' },
    { name: 'cap-wifi2', identity: 'f', band: '5GHz' }
  ], ['cap-wifi1', 'cap-wifi2']);
  assert.deepStrictEqual(plan.steps, [{ from: 'cap-wifi1', to: 'f-5g' }]);
  assert.strictEqual(plan.conflicts.length, 1);
});
test('an unsafe identity is never turned into an unquoted interface name', () => {
  const plan = planCapRenames([{ name: 'cap-wifi1', identity: 'bad name;', band: '2.4GHz' }], ['cap-wifi1']);
  assert.deepStrictEqual(plan.steps, []);
  assert.strictEqual(plan.interfaces[0].name, 'cap-wifi1');
});
test('executing a plan reports the names that really exist after a failure', async () => {
  const plan = planCapRenames([
    { name: 'cap-wifi1', identity: 'front', band: '2.4GHz' },
    { name: 'cap-wifi2', identity: 'front', band: '5GHz' }
  ], ['cap-wifi1', 'cap-wifi2']);
  const commands = [];
  const mt = {
    async exec(cmd) {
      commands.push(cmd);
      // RouterOS prints the error with exit status 0; exec() resolves.
      if (cmd.includes('front-5g')) return 'failure: already have such name';
      return '';
    }
  };
  const result = await executeCapRenames(mt, '/interface/wifi', plan, quiet);
  assert.deepStrictEqual(commands[0], '/interface/wifi set [find name="cap-wifi1"] name="front-2g"');
  assert.deepStrictEqual(result, [
    { name: 'front-2g', identity: 'front', band: '2.4GHz' },
    { name: 'cap-wifi2', identity: 'front', band: '5GHz' }
  ]);
});

section('discoverCapInterfaces against a fake controller');
test('new CAP is found, renamed and returned with its identity', async () => {
  const commands = [];
  const mt = {
    async exec(cmd) {
      commands.push(cmd);
      if (cmd.includes('radio print')) return RADIO_DETAIL;
      if (cmd.includes('remote-cap print')) return REMOTE_CAPS;
      if (cmd.includes('print terse')) return WIFI_TERSE;
      return '';
    }
  };
  const log = console.log;
  console.log = quiet;
  let found;
  try { found = await discoverCapInterfaces(mt, '/interface/wifi', 'wifi-qcom'); } finally { console.log = log; }
  assert.deepStrictEqual(found.filter(f => f.identity === 'outdoor-wap-front'), [
    { name: 'outdoor-wap-front-2g', identity: 'outdoor-wap-front', band: '2.4GHz' },
    { name: 'outdoor-wap-front-5g', identity: 'outdoor-wap-front', band: '5GHz' }
  ]);
  assert.strictEqual(found.length, 4);
  const renames = commands.filter(c => / set \[find name=/.test(c));
  assert.deepStrictEqual(renames, [
    '/interface/wifi set [find name="cap-wifi1"] name="outdoor-wap-front-2g"',
    '/interface/wifi set [find name="cap-wifi2"] name="outdoor-wap-front-5g"'
  ]);
});

// Live regression (managed-wap-north, cAPGi-5HaxD2HaxD, swapped radios):
// interfaces already correctly named -2g/-5g, the -2g radio entry not yet
// listed when discovery ran. The board-type swap was applied to the -2g name
// and flipped it to 5GHz.
const MWN_TERSE = WIFI_TERSE.split('\n').filter(l => l.includes('managed-wap-north')).join('\n');
const MWN_RADIO_PARTIAL = RADIO_DETAIL.split(/\n(?=\s*\d+\s)/)
  .filter(e => e.includes('interface=managed-wap-north-5g')).join('\n');
test('band fallback trusts an existing -2g/-5g name, even on a swapped board', () => {
  assert.strictEqual(bandFromName('managed-wap-north-2g', true), '2.4GHz');
  assert.strictEqual(bandFromName('managed-wap-north-5g', true), '5GHz');
});
test('a correctly named cAP ax with a missing radio entry is not flipped or renamed', async () => {
  const commands = [];
  const mt = {
    async exec(cmd) {
      commands.push(cmd);
      if (cmd.includes('radio print')) return MWN_RADIO_PARTIAL;
      if (cmd.includes('remote-cap print')) return REMOTE_CAPS;  // board-name cAPGi-5HaxD2HaxD
      if (cmd.includes('print terse')) return MWN_TERSE;
      return '';
    }
  };
  const log = console.log;
  console.log = quiet;
  let found;
  try { found = await discoverCapInterfaces(mt, '/interface/wifi', 'wifi-qcom'); } finally { console.log = log; }
  assert.deepStrictEqual(found, [
    { name: 'managed-wap-north-2g', identity: 'managed-wap-north', band: '2.4GHz' },
    { name: 'managed-wap-north-5g', identity: 'managed-wap-north', band: '5GHz' }
  ]);
  assert.deepStrictEqual(commands.filter(c => / set /.test(c)), []);
});

section('Waiting for CAPs to join');
test('a CAP whose interface has no radio band reported yet is not ready', () => {
  const missing = capsNotReady({ remoteCaps: REMOTE_CAPS, interfaces: MWN_TERSE, radios: MWN_RADIO_PARTIAL },
    ['managed-wap-north']);
  assert.strictEqual(missing.length, 1);
  assert.match(missing[0].reason, /no radio band reported yet for managed-wap-north-2g/);
});
test('ready when every CAP is Ok with all its radio interfaces', () => {
  const missing = capsNotReady({ remoteCaps: REMOTE_CAPS, interfaces: WIFI_TERSE, radios: RADIO_DETAIL },
    ['outdoor-wap-front', 'managed-wap-north']);
  assert.deepStrictEqual(missing, []);
});
test('a CAP absent from remote-cap is named with a reason', () => {
  const missing = capsNotReady({ remoteCaps: REMOTE_CAPS, interfaces: WIFI_TERSE, radios: RADIO_DETAIL },
    ['outdoor-wap-front', 'shed-wap']);
  assert.deepStrictEqual(missing.map(m => m.identity), ['shed-wap']);
  assert.match(missing[0].reason, /not in remote-cap/);
});
test('a CAP that is connected but not Ok is not ready', () => {
  const joining = REMOTE_CAPS.replace('state="Ok"', 'state="Join"');
  const missing = capsNotReady({ remoteCaps: joining, interfaces: WIFI_TERSE, radios: RADIO_DETAIL }, ['outdoor-wap-front']);
  assert.match(missing[0].reason, /Join/);
});
test('a CAP Ok in remote-cap but with no radio interface yet is not ready', () => {
  const noIfaces = WIFI_TERSE.split('\n').filter(l => !l.includes('cap-wifi2')).join('\n');
  const missing = capsNotReady({ remoteCaps: REMOTE_CAPS, interfaces: noIfaces, radios: RADIO_DETAIL }, ['outdoor-wap-front']);
  assert.match(missing[0].reason, /1\/2 radio interface/);
});
test('waitForCaps polls until the late CAP appears', async () => {
  let t = 0;
  let polls = 0;
  const mt = {
    async exec(cmd) {
      if (cmd.includes('remote-cap')) { polls++; return polls < 3 ? REMOTE_CAPS.split('\n\n')[1] : REMOTE_CAPS; }
      if (cmd.includes('radio print')) return RADIO_DETAIL;
      return WIFI_TERSE;
    }
  };
  const res = await waitForCaps(mt, ['outdoor-wap-front', 'managed-wap-north'], {
    timeoutMs: 60000, intervalMs: 3000, sleep: async ms => { t += ms; }, now: () => t, log: quiet
  });
  assert.strictEqual(res.ready, true);
  assert.strictEqual(polls, 3);
  assert.strictEqual(t, 6000);
});
test('waitForCaps stops at the timeout and names who never showed up', async () => {
  let t = 0;
  const mt = { async exec(cmd) { return cmd.includes('remote-cap') ? REMOTE_CAPS : cmd.includes('radio') ? RADIO_DETAIL : WIFI_TERSE; } };
  const res = await waitForCaps(mt, ['outdoor-wap-front', 'ghost-wap'], {
    timeoutMs: 10000, intervalMs: 3000, sleep: async ms => { t += ms; }, now: () => t, log: quiet
  });
  assert.strictEqual(res.ready, false);
  assert.deepStrictEqual(res.missing.map(m => m.identity), ['ghost-wap']);
  assert.strictEqual(t, 10000);
});
test('a controller query error keeps waiting rather than passing', async () => {
  let t = 0;
  const mt = { async exec() { throw new Error('timeout'); } };
  const res = await waitForCaps(mt, ['a'], { timeoutMs: 6000, intervalMs: 3000, sleep: async ms => { t += ms; }, now: () => t, log: quiet });
  assert.strictEqual(res.ready, false);
  assert.match(res.missing[0].reason, /controller query failed/);
});

section('CAP-operated interfaces on the controller');
test('no running poll, retry or toggle for a CAP-operated interface', async () => {
  const commands = [];
  let slept = 0;
  const mt = { async exec(cmd) { commands.push(cmd); return cmd.includes('count-only') ? '1' : 'false'; } };
  const log = console.log;
  console.log = quiet;
  let problem;
  try {
    problem = await ensureWifiInterfaceUp(mt, '/interface/wifi', 'outdoor-wap-east-2g-ssid2',
      { capOperated: true, sleep: async ms => { slept += ms; } });
  } finally { console.log = log; }
  assert.strictEqual(problem, null);
  assert.strictEqual(slept, 0);
  assert.deepStrictEqual(commands, ['/interface/wifi print count-only where name="outdoor-wap-east-2g-ssid2" and bound']);
});
test('a CAP-operated interface not bound yet is a note, not a dead SSID', async () => {
  const mt = { async exec() { return '0'; } };
  const lines = [];
  const log = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  let problem;
  try { problem = await ensureWifiInterfaceUp(mt, '/interface/wifi', 'x-5g', { capOperated: true }); } finally { console.log = log; }
  assert.strictEqual(problem, null);
  assert.match(lines.join('\n'), /not bound by its CAP yet/);
});

section('Local fallback while connected to CAPsMAN');
// Real `/interface wifi cap print` from outdoor-wap-front (RouterOS 7.21).
const CAP_CONNECTED = `                    enabled: yes
       discovery-interfaces: capsman-vlan
                certificate: request
         caps-man-addresses: 10.252.50.1
              slaves-static: yes
      requested-certificate: CAP-04F41C078FC0
   current-caps-man-address: 04:F4:1C:93:F5:E2%capsman-vlan
  current-caps-man-identity: managed-wap-south`;
test('a CAP with a current CAPsMAN address is connected', () => {
  assert.strictEqual(capConnected(CAP_CONNECTED), true);
});
test('an empty address is not read from the next line', () => {
  const disconnected = CAP_CONNECTED
    .replace('04:F4:1C:93:F5:E2%capsman-vlan', '')
    .replace('managed-wap-south', '');
  assert.strictEqual(capConnected(disconnected), false);
  assert.strictEqual(capConnected(''), false);
});
test('a standby fallback SSID is not polled, retried or bounced', async () => {
  const commands = [];
  const mt = { async exec(cmd) { commands.push(cmd); return 'false'; } };
  const problem = await ensureWifiInterfaceUp(mt, '/interface/wifi', 'wifi1-ssid4', { standby: true });
  assert.strictEqual(problem, null);
  assert.deepStrictEqual(commands, []);
});

section('Stagger gate');
test('concurrent turns are granted at least the gap apart, first at once', async () => {
  let t = 0;
  const granted = [];
  const sleeps = [];
  const gate = createStaggerGate(10000, { now: () => t, sleep: async ms => { sleeps.push(ms); } });
  await Promise.all(['a', 'b', 'c'].map(async name => { await gate.turn(); granted.push(name); }));
  assert.deepStrictEqual(sleeps, [10000, 20000]);
  assert.strictEqual(granted.length, 3);
});
test('a turn requested after the gap has passed does not wait', async () => {
  let t = 0;
  const sleeps = [];
  const gate = createStaggerGate(10000, { now: () => t, sleep: async ms => { sleeps.push(ms); } });
  await gate.turn();
  t = 25000;
  await gate.turn();
  t = 30000;
  await gate.turn();
  assert.deepStrictEqual(sleeps, [5000]);
});
test('a zero gap never waits', async () => {
  const sleeps = [];
  const gate = createStaggerGate(0, { now: () => 0, sleep: async ms => { sleeps.push(ms); } });
  await Promise.all([gate.turn(), gate.turn()]);
  assert.deepStrictEqual(sleeps, []);
});

section('CAP certificate');
test('cap.certificate: request becomes certificate=request', () => {
  assert.strictEqual(capCertificateArg({}, { certificate: 'request' }), 'certificate=request');
  assert.strictEqual(capCertificateArg({ certificate: 'request' }), 'certificate=request');
  assert.strictEqual(capCertificateArg({}, {}), '');
});
test('an unsafe certificate value is refused', () => {
  assert.throws(() => capCertificateArg({ certificate: 'x; /system reset' }), /Unsafe/);
});

section('Concurrent output');
test('every line of a concurrent device\'s output is labelled', () => {
  assert.strictEqual(prefixLines('shed-wap', 'a\nb'), '[shed-wap] a\n[shed-wap] b');
});
test('labels follow each concurrent task', async () => {
  // The prefixing wrapper is installed on the first withLogPrefix() call and
  // wraps whatever console.log is then. This must be the first call in this
  // process, so the wrapper sits on top of the capture.
  const out = [];
  const realLog = console.log;
  console.log = (...a) => out.push(a.join(' '));
  try {
    await Promise.all([
      withLogPrefix('a', async () => { console.log('one'); await new Promise(r => setTimeout(r, 5)); console.log('three'); }),
      withLogPrefix('b', async () => { await null; console.log('two\nlines'); })
    ]);
    console.log('outside');
  } finally { console.log = realLog; }
  assert.deepStrictEqual(out, ['[a] one', '[b] two\n[b] lines', '[a] three', 'outside']);
});

(async () => {
  for (const run of pending) await run();
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
