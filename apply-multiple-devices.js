#!/usr/bin/env node

const fs = require('fs');
const yaml = require('js-yaml');
const { configureMikroTik, configureCapInterfacesOnController, configureLocalCapFallback, configureAccessLists, extractHostname } = require('./mikrotik-no-vlan-filtering.js');
const { validateRouterConfig } = require('./lib/validate-router');
const { waitForCapsOnController } = require('./lib/capsman');
const { capIdentityOf, createStaggerGate } = require('./lib/cap-discovery');
const { AsyncLocalStorage } = require('async_hooks');
const util = require('util');

const DEFAULT_CAP_WAIT_SECS = 120;
// A CAP-mode restart drops a CAP's radios for about 8-10s on the live fleet
// (2s disabled + ~6-8s for CAPsMAN to rebind; Phase 2 CAPs were all back
// within 7s of the last finishing). A 10s gap means the previous CAP is
// usually back before the next drops: at most one or two APs down at once,
// for about 10s x (CAPs - 1) of extra time per phase.
const DEFAULT_CAP_STAGGER_SECS = 10;

// Concurrent CAP work interleaves output. Every console line printed inside
// withLogPrefix() carries that device's label, so the log stays readable.
const logContext = new AsyncLocalStorage();
let logPrefixInstalled = false;
function installLogPrefix() {
  if (logPrefixInstalled) return;
  logPrefixInstalled = true;
  for (const method of ['log', 'error', 'warn']) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
      const label = logContext.getStore();
      if (!label) return original(...args);
      return original(prefixLines(label, util.format(...args)));
    };
  }
}

/**
 * Prefix every line of a message with a device label.
 * @param {string} label
 * @param {string} text
 * @returns {string}
 */
function prefixLines(label, text) {
  return text.split('\n').map(line => `[${label}] ${line}`).join('\n');
}

/**
 * Run fn with console output prefixed by label (for concurrent devices).
 * @template T
 * @param {string} label
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function withLogPrefix(label, fn) {
  installLogPrefix();
  return logContext.run(label, fn);
}

function capLabel(cap) {
  return capIdentityOf(cap) || cap.device?.host || 'cap';
}

/**
 * A later phase failed for a device that already has a result. Flip that
 * result to failed (same shape the summary already prints) instead of listing
 * the device twice. Adds a new failed entry if the device has none.
 */
function markDegraded(results, index, host, role, message) {
  const existing = results.find(r => r.index === index && r.role === role);
  if (existing) {
    existing.error = existing.success ? message : `${existing.error}; ${message}`;
    existing.success = false;
  } else {
    results.push({ index, host, role, success: false, error: message });
  }
}

function loadConfig(configFile) {
  try {
    const fileContents = fs.readFileSync(configFile, 'utf8');
    const config = yaml.load(fileContents);
    return config;
  } catch (e) {
    console.error(`Error loading config file: ${e.message}`);
    process.exit(1);
  }
}

/**
 * Resolve SSIDs for a device by merging device-level SSID references with deployment-level SSID templates.
 *
 * Device SSIDs specify which SSIDs to broadcast and on which bands.
 * Deployment SSIDs provide the PSK, VLAN, and roaming settings.
 *
 * @param {Array<Object>} deviceSsids - Device-level SSID references with ssid name and bands
 * @param {Array<Object>} deploymentSsids - Deployment-level SSID templates with PSK, VLAN, roaming
 * @returns {Array<Object>} - Fully resolved SSIDs with all settings
 */
function resolveSsidsForDevice(deviceSsids, deploymentSsids) {
  if (!deviceSsids || deviceSsids.length === 0) {
    return [];  // No SSIDs listed = no SSIDs broadcast
  }

  // Build lookup by SSID name for PSK/VLAN/roaming
  const templates = new Map(deploymentSsids.map(s => [s.ssid, s]));
  const resolved = [];

  for (const deviceSsid of deviceSsids) {
    const template = templates.get(deviceSsid.ssid);
    if (!template) {
      throw new Error(`SSID "${deviceSsid.ssid}" not found in deployment-level ssids`);
    }
    if (!deviceSsid.bands || deviceSsid.bands.length === 0) {
      throw new Error(`SSID "${deviceSsid.ssid}" must specify bands`);
    }
    resolved.push({
      ssid: template.ssid,
      passphrase: template.passphrase,
      vlan: template.vlan,
      roaming: template.roaming,
      bands: deviceSsid.bands
    });
  }

  return resolved;
}

function validateDeviceConfig(config, index, deploymentSsids) {
  const errors = [];
  const role = config.role || 'standalone';

  if (!config.device) {
    errors.push(`Device ${index}: Missing device configuration`);
  } else {
    if (!config.device.host) errors.push(`Device ${index}: Missing device.host`);
    if (!config.device.username) errors.push(`Device ${index}: Missing device.username`);
    if (!config.device.password) errors.push(`Device ${index}: Missing device.password`);
  }

  // Build lookup map from deployment-level SSIDs for reference validation
  const deploymentSsidMap = new Map((deploymentSsids || []).map(s => [s.ssid, s]));

  // CAP devices can have optional SSIDs for per-WAP customization
  if (role === 'cap') {
    // Validate CAP-specific config - support both capsman.* (new) and cap.* (legacy)
    const capsmanConfig = config.capsman || {};
    const legacyCapConfig = config.cap || {};
    const controllerAddresses = capsmanConfig.controllerAddresses || legacyCapConfig.controllerAddresses || [];
    if (controllerAddresses.length === 0) {
      errors.push(`Device ${index} (CAP): Missing capsman.controllerAddresses`);
    }

    // Validate per-device SSIDs if present (must reference deployment-level SSIDs)
    if (config.ssids && config.ssids.length > 0) {
      config.ssids.forEach((ssid, ssidIndex) => {
        if (!ssid.ssid) {
          errors.push(`Device ${index}, SSID ${ssidIndex}: missing ssid name`);
        } else if (!deploymentSsidMap.has(ssid.ssid)) {
          errors.push(`Device ${index}, SSID ${ssidIndex}: SSID "${ssid.ssid}" not found in deployment-level ssids`);
        }
        if (!ssid.bands || ssid.bands.length === 0) {
          errors.push(`Device ${index}, SSID ${ssidIndex}: missing bands`);
        }
        if (ssid.bands) {
          ssid.bands.forEach(band => {
            if (band !== '2.4GHz' && band !== '5GHz') {
              errors.push(`Device ${index}, SSID ${ssidIndex}: invalid band '${band}'`);
            }
          });
        }
      });
    }
  } else if (role === 'router') {
    // Routers need the same lan/wan checks the single-device path applies.
    // SSIDs are optional for this role and no CAPsMAN ordering applies.
    const router = validateRouterConfig(config, `Device ${index} (router)`);
    errors.push(...router.errors);
    router.warnings.forEach(w => console.warn(`⚠️  ${w}`));
  } else {
    // Controller and standalone devices need SSIDs
    const ssids = config.ssids || [];

    // Determine if this is per-device reference format or legacy full-SSID format
    // Reference format: device SSIDs only have ssid+bands, no passphrase
    // Legacy format: device SSIDs have passphrase (or fall back to deploymentSsids)
    const isReferenceFormat = ssids.length > 0 && !ssids[0].passphrase && deploymentSsidMap.size > 0;

    if (isReferenceFormat) {
      // Reference format: validate that SSIDs exist in deployment templates
      ssids.forEach((ssid, ssidIndex) => {
        if (!ssid.ssid) {
          errors.push(`Device ${index}, SSID ${ssidIndex}: missing ssid name`);
        } else if (!deploymentSsidMap.has(ssid.ssid)) {
          errors.push(`Device ${index}, SSID ${ssidIndex}: SSID "${ssid.ssid}" not found in deployment-level ssids`);
        }
        if (!ssid.bands || ssid.bands.length === 0) {
          errors.push(`Device ${index}, SSID ${ssidIndex}: missing bands`);
        }
        if (ssid.bands) {
          ssid.bands.forEach(band => {
            if (band !== '2.4GHz' && band !== '5GHz') {
              errors.push(`Device ${index}, SSID ${ssidIndex}: invalid band '${band}'`);
            }
          });
        }
      });

      // Validate deployment-level SSIDs have required fields
      deploymentSsids.forEach((ssid, ssidIndex) => {
        if (!ssid.ssid) errors.push(`Deployment SSID ${ssidIndex}: missing ssid`);
        if (!ssid.passphrase) errors.push(`Deployment SSID ${ssidIndex}: missing passphrase`);
        if (ssid.passphrase === 'UNKNOWN') {
          errors.push(`Deployment SSID ${ssidIndex} (${ssid.ssid}): passphrase is UNKNOWN - please set a real passphrase`);
        }
        if (ssid.vlan === undefined) errors.push(`Deployment SSID ${ssidIndex}: missing vlan`);
      });
    } else {
      // Legacy format: device has full SSIDs OR use deploymentSsids as fallback
      const effectiveSsids = ssids.length > 0 ? ssids : (deploymentSsids || []);

      if (effectiveSsids.length === 0) {
        errors.push(`Device ${index}: No SSIDs defined`);
      }

      effectiveSsids.forEach((ssid, ssidIndex) => {
        if (!ssid.ssid) errors.push(`Device ${index}, SSID ${ssidIndex}: missing ssid`);
        if (!ssid.passphrase) errors.push(`Device ${index}, SSID ${ssidIndex}: missing passphrase`);
        if (ssid.passphrase === 'UNKNOWN') {
          errors.push(`Device ${index}, SSID ${ssidIndex} (${ssid.ssid}): passphrase is UNKNOWN - please set a real passphrase. UNKNOWN is used in backups when passphrases cannot be retrieved from devices.`);
        }
        if (ssid.vlan === undefined) errors.push(`Device ${index}, SSID ${ssidIndex}: missing vlan`);
        if (!ssid.bands || ssid.bands.length === 0) {
          errors.push(`Device ${index}, SSID ${ssidIndex}: missing bands`);
        }
        if (ssid.bands) {
          ssid.bands.forEach(band => {
            if (band !== '2.4GHz' && band !== '5GHz') {
              errors.push(`Device ${index}, SSID ${ssidIndex}: invalid band '${band}'`);
            }
          });
        }
      });
    }
  }

  return errors;
}

// Check if deployment uses CAPsMAN (has devices with role: controller or cap)
function isCapsmanDeployment(devices) {
  return devices.some(d => d.role === 'controller' || d.role === 'cap');
}

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0) {
    console.log('Usage: node apply-multiple-devices.js <config-file.yaml> [options]');
    console.log('');
    console.log('Options:');
    console.log('  --parallel       Apply configurations in parallel (faster but causes network-wide outage)');
    console.log('  --sequential     Apply configurations sequentially (default, clearer output).');
    console.log('                   CAPsMAN: CAPs are configured concurrently by default; this');
    console.log('                   restores one CAP at a time with the stagger delay');
    console.log('  --delay <secs>   Wait between devices for client roaming (default: 5, sequential only)');
    console.log('  --no-delay       Skip delay between devices');
    console.log(`  --cap-wait <secs> CAPsMAN: max wait for all CAPs to join the controller (default: ${DEFAULT_CAP_WAIT_SECS})`);
    console.log(`  --cap-stagger <secs> CAPsMAN: min gap between CAPs dropping radios when concurrent (default: ${DEFAULT_CAP_STAGGER_SECS})`);
    console.log('');
    console.log('Examples:');
    console.log('  node apply-multiple-devices.js multiple-devices.yaml');
    console.log('  node apply-multiple-devices.js multiple-devices.yaml --delay 10');
    console.log('  node apply-multiple-devices.js multiple-devices.yaml --no-delay');
    console.log('  node apply-multiple-devices.js multiple-devices.yaml --parallel');
    console.log('');
    console.log('The config file should contain a "devices" array with device configurations.');
    console.log('Use backup-multiple-devices.js to generate this file from existing devices.');
    console.log('');
    console.log('Note: WiFi clients experience brief disconnection during reconfiguration.');
    console.log('      The --delay option (default 5s) allows clients to roam between APs.');
    process.exit(1);
  }

  const configFile = args[0];
  const parallel = args.includes('--parallel');
  const noDelay = args.includes('--no-delay');

  // Parse --delay <seconds> option
  let staggerDelay = 5; // Default 5 seconds
  const delayIndex = args.indexOf('--delay');
  if (delayIndex !== -1 && args[delayIndex + 1]) {
    const parsedDelay = parseInt(args[delayIndex + 1], 10);
    if (!isNaN(parsedDelay) && parsedDelay >= 0) {
      staggerDelay = parsedDelay;
    }
  }
  if (noDelay) {
    staggerDelay = 0;
  }

  // CAPsMAN: CAPs are configured concurrently unless --sequential.
  const sequentialCaps = args.includes('--sequential');

  // CAPsMAN: minimum gap between CAPs dropping their radios when concurrent.
  let capStaggerSecs = DEFAULT_CAP_STAGGER_SECS;
  const capStaggerIndex = args.indexOf('--cap-stagger');
  if (capStaggerIndex !== -1 && args[capStaggerIndex + 1]) {
    const parsed = parseFloat(args[capStaggerIndex + 1]);
    if (!isNaN(parsed) && parsed >= 0) capStaggerSecs = parsed;
  }

  // CAPsMAN: how long to wait for every CAP to (re)join the controller.
  let capWaitSecs = DEFAULT_CAP_WAIT_SECS;
  const capWaitIndex = args.indexOf('--cap-wait');
  if (capWaitIndex !== -1 && args[capWaitIndex + 1]) {
    const parsed = parseInt(args[capWaitIndex + 1], 10);
    if (!isNaN(parsed) && parsed >= 0) capWaitSecs = parsed;
  }

  console.log('=== MikroTik Multi-Device Configuration ===');
  console.log(`Config file: ${configFile}`);
  console.log(`Mode: ${parallel ? 'parallel' : 'sequential'}`);
  if (!parallel && staggerDelay > 0) {
    console.log(`Stagger delay: ${staggerDelay}s between devices (for client roaming)`);
  }
  console.log('');

  console.log(`Loading configuration from: ${configFile}`);
  const config = loadConfig(configFile);

  if (!config.devices || !Array.isArray(config.devices)) {
    console.error('✗ Config file must contain a "devices" array');
    process.exit(1);
  }

  const devices = config.devices;
  const deploymentCountry = config.country;  // Top-level country for all devices
  const deploymentSyslog = config.syslog;    // Top-level syslog for all devices
  console.log(`Found ${devices.length} device(s) to configure`);
  if (deploymentCountry) {
    console.log(`Country: ${deploymentCountry} (applies to all devices)`);
  }
  if (deploymentSyslog && deploymentSyslog.server) {
    console.log(`Syslog: ${deploymentSyslog.server}:${deploymentSyslog.port || 514} (applies to all devices)`);
    if (deploymentSyslog.topics) {
      console.log(`  Topics: ${deploymentSyslog.topics.join(', ')}`);
    }
  }
  console.log('');

  // Check for CAPsMAN deployment
  const capsmanMode = isCapsmanDeployment(devices);
  const deploymentSsids = config.ssids || [];  // Deployment-level SSIDs for CAPsMAN
  const capsmanVlan = config.capsmanVlan || null;  // Deployment-level CAPsMAN VLAN config

  if (capsmanVlan) {
    console.log(`CAPsMAN VLAN: ${capsmanVlan.vlan} (Network: ${capsmanVlan.network || 'unspecified'})`);
  }

  if (capsmanMode) {
    const controller = devices.find(d => d.role === 'controller');
    const caps = devices.filter(d => d.role === 'cap');
    console.log('CAPsMAN deployment detected:');
    console.log(`  Controller: ${controller ? controller.device?.host : 'MISSING'}`);
    console.log(`  CAP devices: ${caps.length} (${sequentialCaps ? 'one at a time' : 'configured concurrently'})`);
    if (deploymentSsids.length > 0) {
      console.log(`  Shared SSIDs: ${deploymentSsids.length}`);
    }
    console.log('');

    if (!controller) {
      console.error('✗ CAPsMAN deployment requires a device with role: controller');
      process.exit(1);
    }
  }

  // Validate all devices first
  console.log('Validating configurations...');
  let hasValidationErrors = false;

  for (let i = 0; i < devices.length; i++) {
    const errors = validateDeviceConfig(devices[i], i + 1, deploymentSsids);
    if (errors.length > 0) {
      console.error(`\nValidation errors for device ${i + 1}:`);
      errors.forEach(err => console.error(`  - ${err}`));
      hasValidationErrors = true;
    }
  }

  if (hasValidationErrors) {
    console.error('\n✗ Configuration validation failed');
    process.exit(1);
  }

  console.log('✓ All configurations valid\n');

  // Helper to build mtConfig from deviceConfig
  function buildMtConfig(deviceConfig) {
    // Merge deployment-level country into device wifi config
    let wifi = deviceConfig.wifi;
    if (deploymentCountry && wifi && !wifi.country) {
      wifi = { ...wifi, country: deploymentCountry };
    } else if (deploymentCountry && !wifi) {
      wifi = { country: deploymentCountry };
    }

    const role = deviceConfig.role || 'standalone';

    // Resolve SSIDs for this device
    // New format: device SSIDs are references (ssid+bands only, PSK/VLAN from deployment)
    // Legacy format: device SSIDs are full (have passphrase), or fall back to deploymentSsids
    let ssids = deviceConfig.ssids || [];
    const deviceHasReferenceSsids = ssids.length > 0 && !ssids[0].passphrase && deploymentSsids.length > 0;

    if (deviceHasReferenceSsids) {
      // New per-device format: resolve references against deployment-level templates
      ssids = resolveSsidsForDevice(ssids, deploymentSsids);
    } else if (ssids.length === 0 && (role === 'controller' || role === 'standalone')) {
      // Legacy: no device SSIDs, fall back to deployment-level SSIDs
      ssids = deploymentSsids;
    }
    // Note: CAPs without device SSIDs will have empty ssids array here,
    // they'll get SSIDs from controller during Phase 2.5

    // Build unified capsman config from various sources
    // New unified format: capsman.vlan.id/network/address
    // Legacy formats: cap.capsmanVlan.vlan, capsmanVlan.vlan, capsmanAddress
    const deviceCapsmanConfig = deviceConfig.capsman || {};
    const legacyCap = deviceConfig.cap || {};

    // Build vlan config: prefer new capsman.vlan format, fall back to legacy
    let vlanConfig = null;
    if (capsmanVlan || deviceCapsmanConfig.vlan || legacyCap.capsmanVlan) {
      vlanConfig = {
        // VLAN ID: new format uses 'id', legacy uses 'vlan'
        id: deviceCapsmanConfig.vlan?.id ||
            legacyCap.capsmanVlan?.vlan ||
            capsmanVlan?.vlan,
        // Network comes from deployment or device
        network: deviceCapsmanConfig.vlan?.network ||
                 legacyCap.capsmanVlan?.network ||
                 capsmanVlan?.network,
        // Address is always device-specific
        address: deviceCapsmanConfig.vlan?.address ||
                 legacyCap.capsmanVlan?.address ||
                 deviceConfig.capsmanAddress
      };
    }

    return {
      host: deviceConfig.device.host,
      username: deviceConfig.device.username,
      password: deviceConfig.device.password,
      identity: deviceConfig.identity,
      managementInterfaces: deviceConfig.managementInterfaces || ['ether1'],
      disabledInterfaces: deviceConfig.disabledInterfaces || [],
      igmpSnooping: deviceConfig.igmpSnooping,
      lan: deviceConfig.lan,    // Router role: LAN address, ports, DHCP server, DNS
      wan: deviceConfig.wan,    // Router role: uplinks with failover ordering
      wifi,
      syslog: deploymentSyslog,
      ssids,
      role,
      // Unified capsman config
      capsman: {
        ...deviceCapsmanConfig,
        ...legacyCap,  // Include legacy cap fields (controllerAddresses, etc.)
        vlan: vlanConfig
      }
    };
  }

  // Apply configurations
  const results = [];

  // CAPsMAN deployment: controller first, then CAPs
  if (capsmanMode) {
    const controller = devices.find(d => d.role === 'controller');
    const caps = devices.filter(d => d.role === 'cap');
    const standalones = devices.filter(d => !d.role || d.role === 'standalone' || d.role === 'router');

    // Phase 1: Configure controller
    console.log('=== Phase 1: Configuring CAPsMAN Controller ===\n');
    const controllerConfig = buildMtConfig(controller);
    const controllerIndex = devices.indexOf(controller) + 1;

    console.log(`${'='.repeat(60)}`);
    console.log(`[Controller] ${controllerConfig.host}`);
    console.log(`${'='.repeat(60)}`);
    if (controllerConfig.ssids && controllerConfig.ssids.length > 0) {
      console.log(`Master configurations (SSIDs): ${controllerConfig.ssids.length}`);
      controllerConfig.ssids.forEach(ssid => {
        const roamingInfo = [];
        if (ssid.roaming?.fastTransition) roamingInfo.push('802.11r');
        if (ssid.roaming?.rrm) roamingInfo.push('802.11k');
        if (ssid.roaming?.wnm) roamingInfo.push('802.11v');
        const roamingStr = roamingInfo.length > 0 ? ` [${roamingInfo.join(',')}]` : '';
        console.log(`  - ${ssid.ssid} (VLAN ${ssid.vlan}, Bands: ${ssid.bands.join(', ')})${roamingStr}`);
      });
    }
    console.log('');

    try {
      await configureMikroTik(controllerConfig);
      results.push({ index: controllerIndex, host: controllerConfig.host, role: 'controller', success: true });
      console.log(`\n✓ Controller configured: ${controllerConfig.host}`);
    } catch (error) {
      results.push({ index: controllerIndex, host: controllerConfig.host, role: 'controller', success: false, error: error.message });
      console.error(`\n✗ Controller configuration failed: ${error.message}`);
      console.error('Cannot proceed with CAP configuration without controller.');
      process.exit(1);
    }

    // Wait for CAPsMAN to initialize
    console.log('\n⏳ Waiting 5s for CAPsMAN service to initialize...');
    await new Promise(resolve => setTimeout(resolve, 5000));

    // Wait until every configured CAP is connected (remote-cap state Ok) and
    // has its radio interfaces on the controller. A CAP that never shows up
    // is named and counted as failed, not skipped in silence.
    const waitIdentities = [];
    const capByIdentity = new Map();
    for (const cap of caps) {
      const id = capIdentityOf(cap);
      if (id) {
        waitIdentities.push(id);
        capByIdentity.set(id, cap);
      } else {
        console.log(`⚠️  ${cap.device.host}: no identity in config (IP host), cannot check it joined CAPsMAN. Set "identity:" to fix.`);
      }
    }
    async function waitForAllCaps(when) {
      if (waitIdentities.length === 0) return;
      console.log(`⏳ Waiting up to ${capWaitSecs}s for ${waitIdentities.length} CAP(s) to join CAPsMAN with radio interfaces...`);
      const { ready, missing } = await waitForCapsOnController(controllerConfig, waitIdentities, {
        timeoutMs: capWaitSecs * 1000
      });
      if (ready) return;
      console.error(`\n⚠️  ${missing.length} CAP(s) not ready on the controller ${when} after ${capWaitSecs}s:`);
      for (const m of missing) {
        console.error(`    - ${m.identity}: ${m.reason}`);
        const cap = capByIdentity.get(m.identity);
        markDegraded(results, devices.indexOf(cap) + 1, cap.device.host, 'cap',
          `not ready on CAPsMAN controller ${when}: ${m.reason}`);
      }
      console.error('    Those CAPs get no SSIDs/channels from the controller in this run.');
    }

    // Phase 2: Configure CAPs
    if (caps.length > 0) {
      console.log(`\n=== Phase 2: Configuring ${caps.length} CAP Device(s) ===\n`);

      if (!sequentialCaps) {
        // Each CAP is a separate device and Phase 2 writes only to that CAP,
        // so they are configured concurrently. One wait below covers all of
        // them rejoining CAPsMAN. Output lines carry a [CAP] prefix.
        console.log(`Configuring CAPs concurrently, radio drops at least ${capStaggerSecs}s apart (--cap-stagger; --sequential for one at a time)\n`);
        const dropGate = createStaggerGate(capStaggerSecs * 1000);
        const capResults = await Promise.all(caps.map(deviceConfig => {
          const mtConfig = { ...buildMtConfig(deviceConfig), beforeRadioDrop: () => dropGate.turn() };
          const capIndex = devices.indexOf(deviceConfig) + 1;
          return withLogPrefix(capLabel(deviceConfig), async () => {
            try {
              await configureMikroTik(mtConfig);
              console.log(`\n✓ CAP configured: ${mtConfig.host}`);
              return { index: capIndex, host: mtConfig.host, role: 'cap', success: true };
            } catch (error) {
              console.error(`\n✗ CAP configuration failed: ${error.message}`);
              return { index: capIndex, host: mtConfig.host, role: 'cap', success: false, error: error.message };
            }
          });
        }));
        results.push(...capResults);
      } else {
        for (let i = 0; i < caps.length; i++) {
          const deviceConfig = caps[i];
          const mtConfig = buildMtConfig(deviceConfig);
          const capIndex = devices.indexOf(deviceConfig) + 1;

          console.log(`${'='.repeat(60)}`);
          console.log(`[CAP ${i + 1}/${caps.length}] ${mtConfig.host}`);
          console.log(`${'='.repeat(60)}`);
          console.log(`Controller: ${mtConfig.capsman?.controllerAddresses?.join(', ') || 'not specified'}`);
          console.log('');

          try {
            await configureMikroTik(mtConfig);
            results.push({ index: capIndex, host: mtConfig.host, role: 'cap', success: true });
            console.log(`\n✓ CAP configured: ${mtConfig.host}`);
          } catch (error) {
            results.push({ index: capIndex, host: mtConfig.host, role: 'cap', success: false, error: error.message });
            console.error(`\n✗ CAP configuration failed: ${error.message}`);
          }

          // Stagger delay between CAPs
          const isLastCap = i === caps.length - 1;
          if (!isLastCap && staggerDelay > 0) {
            console.log(`\n⏳ Waiting ${staggerDelay}s before next CAP...`);
            await new Promise(resolve => setTimeout(resolve, staggerDelay * 1000));
          }
        }
      }

      // Phase 2.5: Configure CAP interfaces on controller (wifi-qcom only)
      // For wifi-qcom CAPsMAN, CAP interfaces must be configured directly after CAPs connect
      // This function detects the WiFi package and skips if wifiwave2 (uses provisioning rules)
      console.log('\n=== Phase 2.5: Configuring CAP Interfaces on Controller ===\n');
      // Each CAP's Phase 2 reconfigure drops its CAPsMAN session (capsman-vlan
      // and CAP mode are recreated). Wait until every CAP is back, Ok, with
      // its radio interfaces, instead of a fixed sleep that a slow CAP misses.
      await waitForAllCaps('before configuring CAP interfaces');

      // Build array of CAP device configs with wifi settings (txPower, etc.)
      // These are passed to configure per-device settings on CAP interfaces
      // Also include per-device SSIDs if configured (for per-WAP SSID customization)
      const capDeviceConfigs = caps.map(cap => {
        // Resolve SSIDs for this CAP if it has device-level SSID references
        const capSsids = cap.ssids && cap.ssids.length > 0 && !cap.ssids[0].passphrase
          ? resolveSsidsForDevice(cap.ssids, deploymentSsids)
          : null;  // null means use controller's SSIDs

        return {
          host: cap.device?.host,
          identity: cap.identity,
          wifi: cap.wifi,
          ssids: capSsids  // Per-CAP SSIDs (or null for default)
        };
      });

      try {
        await configureCapInterfacesOnController(controllerConfig, capDeviceConfigs);
        console.log('✓ CAP interface configuration complete');
      } catch (error) {
        if (error.channelFailures) {
          // RouterOS rejected a channel/radio setting. Everything else was
          // configured, but the radios are not on the channel the YAML asks
          // for: count it as a failure in the summary (and the exit code).
          markDegraded(results, controllerIndex, controllerConfig.host, 'controller', error.message);
          console.error(`✗ CAP interface channel settings failed: ${error.message}`);
        } else {
          console.error(`⚠️  CAP interface configuration warning: ${error.message}`);
          console.error('    CAP interfaces may need manual configuration.');
        }
      }
    }

    // Phase 2.75: Configure access-lists (WAP locking + fleet blocking)
    // Collect lockedDevices from all device configs
    const allLockedDevices = devices.flatMap(device =>
      (device.lockedDevices || []).map(ld => ({
        ...ld,
        lockToAp: device.identity || extractHostname(device.device?.host)
      }))
    );

    // Top-level blockedDevices: reject across the whole fleet
    const allBlockedDevices = config.blockedDevices || [];

    if (allLockedDevices.length > 0 || allBlockedDevices.length > 0) {
      console.log(`\n=== Phase 2.75: Configuring Access-Lists (${allLockedDevices.length} locked, ${allBlockedDevices.length} blocked) ===\n`);
      try {
        await configureAccessLists(controllerConfig, allLockedDevices, deploymentSsids, devices, allBlockedDevices);
        console.log('✓ Access-list configuration complete');
      } catch (error) {
        console.error(`⚠️  Access-list configuration warning: ${error.message}`);
        console.error('    Locked/blocked devices may not be properly configured.');
      }
    }

    // Phase 2.6: Configure local WiFi fallback on CAP devices
    // This allows CAPs to continue providing WiFi even when controller is unreachable
    // Uses per-device SSIDs if configured, otherwise deployment-level SSIDs
    const capsWithSsids = caps.filter(cap => {
      // CAP needs SSIDs either at device level or deployment level
      return (cap.ssids && cap.ssids.length > 0) || deploymentSsids.length > 0;
    });

    if (capsWithSsids.length > 0) {
      console.log(`\n=== Phase 2.6: Configuring Local WiFi Fallback on CAP Devices ===\n`);

      // Phase 2.6 writes only to each CAP (never the controller), so CAPs run
      // concurrently and their rebind waits overlap. --sequential keeps the
      // old one-at-a-time order.
      const fallbackGate = sequentialCaps ? null : createStaggerGate(capStaggerSecs * 1000);
      const configureFallback = async (cap) => {
        const capConfig = {
          beforeRadioDrop: fallbackGate ? () => fallbackGate.turn() : undefined,
          host: cap.device.host,
          username: cap.device.username,
          password: cap.device.password,
          identity: cap.identity,
          wifi: cap.wifi
        };

        // Resolve SSIDs for this CAP if it has device-level SSID references
        const capSsids = cap.ssids && cap.ssids.length > 0 && !cap.ssids[0].passphrase
          ? resolveSsidsForDevice(cap.ssids, deploymentSsids)
          : deploymentSsids;  // Fall back to deployment-level SSIDs

        try {
          // Only a RouterOS rejection of a channel/radio setting fails the CAP.
          // Other fallback problems (no WiFi package, connection error) stay
          // non-fatal: CAPsMAN still serves the CAP.
          const fallback = await configureLocalCapFallback(capConfig, capSsids, deploymentCountry || 'United States');
          if (fallback && fallback.channelFailures && fallback.channelFailures.length > 0) {
            markDegraded(results, devices.indexOf(cap) + 1, cap.device.host, 'cap',
              `local WiFi fallback: ${fallback.channelFailures.join('; ')}`);
          }
        } catch (error) {
          // Non-fatal - CAP still works with controller, just no fallback
          console.error(`⚠️  Local fallback warning for ${cap.device.host}: ${error.message}`);
        }
      };

      if (sequentialCaps) {
        for (const cap of capsWithSsids) await configureFallback(cap);
      } else {
        await Promise.all(capsWithSsids.map(cap =>
          withLogPrefix(capLabel(cap), () => configureFallback(cap))));
      }

      console.log('\n✓ Local WiFi fallback configuration complete');

      // The fallback restarts CAP mode on every CAP, which drops its CAPsMAN
      // session again. Confirm they all came back.
      console.log('\n=== Phase 2.6: Waiting for CAPs to rejoin CAPsMAN ===\n');
      await waitForAllCaps('after local fallback');
    }

    // Phase 3: Configure standalone devices (if any mixed in)
    if (standalones.length > 0) {
      console.log(`\n=== Phase 3: Configuring ${standalones.length} Standalone Device(s) ===\n`);
      for (const deviceConfig of standalones) {
        const mtConfig = buildMtConfig(deviceConfig);
        const devIndex = devices.indexOf(deviceConfig) + 1;
        try {
          await configureMikroTik(mtConfig);
          results.push({ index: devIndex, host: mtConfig.host, role: 'standalone', success: true });
        } catch (error) {
          results.push({ index: devIndex, host: mtConfig.host, role: 'standalone', success: false, error: error.message });
        }
      }
    }

  } else if (parallel) {
    // Standard parallel deployment (non-CAPsMAN)
    console.log('Applying configurations in parallel...\n');

    const promises = devices.map(async (deviceConfig, index) => {
      const mtConfig = buildMtConfig(deviceConfig);
      try {
        await configureMikroTik(mtConfig);
        return { index: index + 1, host: mtConfig.host, success: true };
      } catch (error) {
        return { index: index + 1, host: mtConfig.host, success: false, error: error.message };
      }
    });

    const allResults = await Promise.all(promises);
    results.push(...allResults);

  } else {
    // Standard sequential deployment (non-CAPsMAN)
    console.log('Applying configurations sequentially...\n');

    for (let i = 0; i < devices.length; i++) {
      const deviceConfig = devices[i];
      const mtConfig = buildMtConfig(deviceConfig);

      console.log(`\n${'='.repeat(60)}`);
      console.log(`[${i + 1}/${devices.length}] Configuring device: ${mtConfig.host}`);
      console.log(`${'='.repeat(60)}`);
      if (mtConfig.ssids && mtConfig.ssids.length > 0) {
        console.log(`SSIDs to configure: ${mtConfig.ssids.length}`);
        mtConfig.ssids.forEach(ssid => {
          console.log(`  - ${ssid.ssid} (VLAN ${ssid.vlan}, Bands: ${ssid.bands.join(', ')})`);
        });
      }
      console.log('');

      try {
        await configureMikroTik(mtConfig);
        results.push({ index: i + 1, host: mtConfig.host, success: true });
        console.log(`\n✓ Successfully configured ${mtConfig.host}`);
      } catch (error) {
        results.push({ index: i + 1, host: mtConfig.host, success: false, error: error.message });
        console.error(`\n✗ Failed to configure ${mtConfig.host}: ${error.message}`);
      }

      // Stagger delay between devices to allow WiFi clients to roam
      const isLastDevice = i === devices.length - 1;
      if (!isLastDevice && staggerDelay > 0) {
        console.log(`\n⏳ Waiting ${staggerDelay}s for WiFi clients to roam before next device...`);
        await new Promise(resolve => setTimeout(resolve, staggerDelay * 1000));
      }
    }
  }

  // Summary
  console.log(`\n${'='.repeat(60)}`);
  console.log('Configuration Summary');
  console.log(`${'='.repeat(60)}\n`);

  const successful = results.filter(r => r.success);
  const failed = results.filter(r => !r.success);

  console.log(`Total devices: ${devices.length}`);
  console.log(`Successful: ${successful.length}`);
  console.log(`Failed: ${failed.length}`);

  if (successful.length > 0) {
    console.log('\n✓ Successfully configured:');
    successful.forEach(r => {
      const roleStr = r.role ? ` (${r.role})` : '';
      console.log(`  - Device ${r.index}: ${r.host}${roleStr}`);
    });
  }

  if (failed.length > 0) {
    console.log('\n✗ Failed to configure:');
    failed.forEach(r => {
      const roleStr = r.role ? ` (${r.role})` : '';
      console.log(`  - Device ${r.index}: ${r.host}${roleStr} - ${r.error}`);
    });
    process.exit(1);
  }

  if (capsmanMode) {
    console.log('\n✓ CAPsMAN deployment configured successfully!');
    console.log('  CAPs should now be connected to the controller.');
  } else {
    console.log('\n✓ All devices configured successfully!');
  }
}

if (require.main === module) main();

module.exports = { markDegraded, prefixLines, withLogPrefix };
