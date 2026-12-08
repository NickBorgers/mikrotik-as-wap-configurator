/**
 * CAPsMAN controller and CAP configuration
 * Functions for configuring CAPsMAN controllers and CAP devices
 */

const { MikroTikSSH, execStrict } = require('./ssh-client');
const { getWifiPath, getCapsmanPath, getCapPath } = require('./utils');
const {
  setDeviceIdentity,
  detectWifiPackage,
  ensureBridgeInfrastructure,
  configureIgmpSnooping,
  configureManagementInterfaces,
  configureDisabledInterfaces,
  enableDhcpClient,
  configureSyslog,
  configureCapsmanVlan
} = require('./infrastructure');
const {
  detectRadioLayout,
  applyBandSettings,
  configureWifiInterface,
  recheckPendingMasters,
  discoverCapInterfaces
} = require('./wifi-config');
const { capIdentityOf, waitForCaps, capConnected } = require('./cap-discovery');
const { must } = require('./routeros-args');

/**
 * Connect to the controller and wait until every expected CAP is in
 * remote-cap with state Ok and has its radio interfaces (see waitForCaps).
 * Replaces fixed sleeps: CAPs rejoin after their own reconfigure at their
 * own pace, and a CAP that joins late was simply never configured.
 *
 * @param {Object} controllerConfig - host/username/password
 * @param {string[]} identities - CAP identities to wait for
 * @param {Object} [opts] - timeoutMs, intervalMs (passed to waitForCaps)
 * @returns {Promise<{ready: boolean, missing: Array<{identity: string, reason: string}>}>}
 */
async function waitForCapsOnController(controllerConfig, identities, opts = {}) {
  const mt = new MikroTikSSH(
    controllerConfig.host || '192.168.88.1',
    controllerConfig.username || 'admin',
    controllerConfig.password || 'admin'
  );
  try {
    await mt.connect();
    const result = await waitForCaps(mt, identities, opts);
    await mt.close();
    return result;
  } catch (e) {
    await mt.close();
    return {
      ready: false,
      missing: identities.map(identity => ({ identity, reason: `controller unreachable: ${e.message}` }))
    };
  }
}

/**
 * Configure CAP-operated interfaces on a CAPsMAN controller (wifi-qcom specific)
 * This configures the interfaces directly after CAPs have connected.
 *
 * @param {Object} config - Controller configuration
 * @param {Array<Object>} capDeviceConfigs - Array of CAP device configurations (optional)
 *        Each config should have: host, identity, wifi.['2.4GHz'].txPower, wifi.['5GHz'].txPower
 * @returns {boolean} - Success status
 */
/**
 * Remember an SSID that never came up, for the summary at the end of a run.
 *
 * CAPsMAN has no postcondition mechanism the way the router role does, so the
 * best available behaviour is to make the failure impossible to miss in the
 * output rather than to fail the apply.
 *
 * @param {string[]} sink - Collected problems
 * @param {string|null} problem - Result of configureWifiInterface
 */
function recordDeadSsid(sink, problem) {
  if (problem) sink.push(problem);
}

/**
 * Remember a channel/radio setting that RouterOS rejected.
 *
 * applyBandSettings() returns false (it does not throw) so the rest of the
 * device can still be configured. The enclosing operation finishes its
 * independent work, then reports these as its failure: configureCap() adds
 * them to validationErrors, the controller-side and fallback paths throw or
 * return false, and apply-multiple-devices.js counts the device as failed.
 *
 * @param {string[]} sink - Collected failures
 * @param {boolean} ok - Result of applyBandSettings
 * @param {string} band - '2.4GHz' or '5GHz'
 * @param {string} interfaceName - Interface the settings were meant for
 */
function recordChannelFailure(sink, ok, band, interfaceName) {
  if (!ok) sink.push(`${band} channel/radio settings not applied on ${interfaceName}`);
}

/**
 * Print a summary of SSIDs that were configured but never came up.
 *
 * @param {string[]} problems - Collected problems
 */
function reportDeadSsids(problems) {
  if (problems.length === 0) return;
  console.log('\n========================================');
  console.log(`✗ ${problems.length} SSID(s) were configured but are NOT on the air`);
  console.log('========================================');
  problems.forEach(p => console.log(`  - ${p}`));
  console.log('  Re-run to retry. If it persists, check the radio and channel');
  console.log('  (a DFS channel can hold an interface down during its availability check).');
}

async function configureCapInterfacesOnController(config = {}, capDeviceConfigs = []) {
  const wifiProblems = [];
  const channelFailures = [];
  const pendingMasters = [];
  const mt = new MikroTikSSH(
    config.host || '192.168.88.1',
    config.username || 'admin',
    config.password || 'admin'
  );

  try {
    await mt.connect();

    console.log('\n========================================');
    console.log('Configuring CAP Interfaces (wifi-qcom)');
    console.log('========================================\n');

    const ssids = config.ssids || [];
    const wifiConfig = config.wifi || {};
    const country = wifiConfig.country || 'United States';

    if (ssids.length === 0) {
      console.log('⚠️  No SSIDs configured');
      await mt.close();
      return false;
    }

    // Detect WiFi package (wifi-qcom only in v5.0.0+)
    const wifiPackage = await detectWifiPackage(mt);
    if (!wifiPackage) {
      console.log('✗ Could not detect WiFi package');
      await mt.close();
      return false;
    }

    const wifiPath = getWifiPath(wifiPackage);

    // Discover CAP interfaces
    console.log('=== Discovering CAP Interfaces ===');
    const capInterfaces = await discoverCapInterfaces(mt, wifiPath, wifiPackage);

    if (capInterfaces.length === 0) {
      console.log('⚠️  No CAP interfaces found. CAPs may not have connected yet.');
      console.log('    Wait for CAPs to connect and run this again.');
      await mt.close();
      return false;
    }

    console.log(`Found ${capInterfaces.length} CAP interface(s):`);
    for (const iface of capInterfaces) {
      console.log(`  - ${iface.name} (${iface.band}, CAP ${iface.identity})`);
    }

    // Name every configured CAP that has no interface here. Configuring the
    // rest is still worth doing, but a missing CAP must not pass silently.
    const foundIdentities = new Set(capInterfaces.map(i => i.identity));
    const absentCaps = capDeviceConfigs
      .map(capIdentityOf)
      .filter(id => id && !foundIdentities.has(id));
    if (absentCaps.length > 0) {
      console.log(`⚠️  No controller interfaces for configured CAP(s): ${absentCaps.join(', ')}`);
    }

    // Clean up existing virtual interfaces for CAP master interfaces
    // This ensures idempotency - we start fresh each time
    console.log('\n=== Cleaning Up Old CAP Virtual Interfaces ===');
    for (const capInterface of capInterfaces) {
      try {
        // Check for existing virtual interfaces
        const virtualCheck = await mt.exec(
          `${wifiPath} print terse where master-interface="${capInterface.name}"`
        );

        if (virtualCheck && virtualCheck.trim()) {
          // Count how many virtuals exist
          const lines = virtualCheck.split('\n').filter(l => l.trim());
          if (lines.length > 0) {
            await mt.exec(
              `${wifiPath} remove [find master-interface="${capInterface.name}"]`
            );
            console.log(`  ✓ Removed ${lines.length} virtual interface(s) from ${capInterface.name}`);
          }
        }
      } catch (e) {
        if (!e.message.includes('no such item') && !e.message.includes('not found')) {
          console.log(`  ⚠️  Could not clean ${capInterface.name}: ${e.message}`);
        }
      }
    }

    // Group SSIDs by band
    const ssidsByBand = {
      '2.4GHz': ssids.filter(s => s.bands && s.bands.includes('2.4GHz')),
      '5GHz': ssids.filter(s => s.bands && s.bands.includes('5GHz'))
    };

    // Build a map of CAP identity to device config for quick lookup
    // Identity is extracted from hostname (e.g., managed-wap-north.example.com -> managed-wap-north)
    const capDeviceConfigMap = new Map();
    for (const capConfig of capDeviceConfigs) {
      const identity = capIdentityOf(capConfig);
      if (identity) {
        capDeviceConfigMap.set(identity, capConfig);
      }
    }

    if (capDeviceConfigs.length > 0) {
      console.log(`\n=== Per-Device WiFi Settings Available ===`);
      for (const [identity, cfg] of capDeviceConfigMap) {
        const tx24 = cfg.wifi?.['2.4GHz']?.txPower;
        const tx5 = cfg.wifi?.['5GHz']?.txPower;
        if (tx24 !== undefined || tx5 !== undefined) {
          console.log(`  ${identity}: 2.4GHz=${tx24 !== undefined ? tx24 + 'dBm' : 'default'}, 5GHz=${tx5 !== undefined ? tx5 + 'dBm' : 'default'}`);
        }
      }
    }

    // Configure each CAP interface
    console.log('\n=== Configuring CAP Interfaces ===');

    // Collect channel settings to apply after all interfaces are configured
    // Channel settings must be applied LAST because CAPsMAN operations during
    // virtual interface creation can reset channel.frequency to auto-select.
    // See: https://github.com/NickBorgers/mikrotik-as-wap-configurator/issues/10
    const pendingChannelSettings = [];

    for (const capInterface of capInterfaces) {
      // Identity comes from the interface's cap= field (discovery), so a CAP
      // whose interface could not be renamed is still matched to its config.
      const capIdentity = capInterface.identity || capInterface.name.replace(/-(2g|5g)$/, '');
      const capDeviceConfig = capDeviceConfigMap.get(capIdentity);

      // Use per-CAP SSIDs if configured, otherwise fall back to controller's SSIDs
      const effectiveSsids = capDeviceConfig?.ssids || ssids;
      const bandSsids = effectiveSsids.filter(s => s.bands && s.bands.includes(capInterface.band));

      if (!bandSsids || bandSsids.length === 0) {
        // No SSIDs for this band - disable the interface
        console.log(`\nDisabling ${capInterface.name} - no SSIDs configured for ${capInterface.band}`);
        try {
          await mt.exec(`${wifiPath} set ${capInterface.name} disabled=yes`);
          console.log(`  ✓ Disabled ${capInterface.name}`);
        } catch (e) {
          console.log(`  ⚠️  Could not disable ${capInterface.name}: ${e.message}`);
        }
        continue;
      }

      // Get band-specific settings (txPower, etc.) from CAP device config
      const bandSettings = capDeviceConfig?.wifi?.[capInterface.band] || {};

      // Configure primary SSID on master interface
      const primarySsid = bandSsids[0];
      console.log(`\nConfiguring ${capInterface.name} with SSID: ${primarySsid.ssid}`);

      recordDeadSsid(wifiProblems, await configureWifiInterface(
        mt, wifiPath, capInterface.name, primarySsid, country, bandSettings,
        { capOperated: true }
      ));

      // Create virtual interfaces for additional SSIDs
      for (let i = 1; i < bandSsids.length; i++) {
        const additionalSsid = bandSsids[i];
        const virtualName = `${capInterface.name}-ssid${i + 1}`;

        console.log(`\nCreating virtual interface ${virtualName} for SSID: ${additionalSsid.ssid}`);

        // Create virtual interface
        try {
          await mt.exec(`${wifiPath} add master-interface=${capInterface.name} name="${virtualName}"`);
          console.log(`  ✓ Created virtual interface ${virtualName}`);
        } catch (e) {
          if (e.message.includes('already have') || e.message.includes('exists')) {
            console.log(`  ✓ Virtual interface ${virtualName} already exists`);
          } else {
            console.log(`  ⚠️  Could not create ${virtualName}: ${e.message}`);
            continue;
          }
        }

        // Small delay for interface registration
        await new Promise(resolve => setTimeout(resolve, 300));

        recordDeadSsid(wifiProblems, await configureWifiInterface(
          mt, wifiPath, virtualName, additionalSsid, country, bandSettings,
          { capOperated: true }
        ));
      }

      // Collect channel settings to apply at the end
      if (bandSettings.channel || bandSettings.frequency) {
        pendingChannelSettings.push({
          name: capInterface.name,
          band: capInterface.band,
          bandSettings
        });
      }
    }

    // === Configure Controller Local Radios ===
    // The controller also acts as an AP (hybrid mode). Phase 1 sets wifi1/wifi2 to
    // capsman-or-local but never applies SSID/security/datapath. This section ensures
    // controller local radios have correct per-SSID settings (FT, steering, datapath/VLAN).
    console.log('\n=== Configuring Controller Local Radios ===');

    // Detect radio layout (handles swapped radios on cAP ax, etc.)
    const { interface24, interface5 } = await detectRadioLayout(mt);
    const bandToInterface = {
      '2.4GHz': interface24,
      '5GHz': interface5
    };

    // Clean up old virtual interfaces on controller local radios only
    // (NOT remote CAP interfaces - those were already handled above)
    console.log('\n--- Cleaning Up Old Controller Virtual Interfaces ---');
    for (const masterIface of [interface24, interface5]) {
      try {
        const virtualCheck = await mt.exec(
          `${wifiPath} print terse where master-interface="${masterIface}"`
        );
        if (virtualCheck && virtualCheck.trim()) {
          const lines = virtualCheck.split('\n').filter(l => l.trim());
          if (lines.length > 0) {
            await mt.exec(
              `${wifiPath} remove [find master-interface="${masterIface}"]`
            );
            console.log(`  ✓ Removed ${lines.length} virtual interface(s) from ${masterIface}`);
          }
        }
      } catch (e) {
        if (!e.message.includes('no such item') && !e.message.includes('not found')) {
          console.log(`  ⚠️  Could not clean ${masterIface}: ${e.message}`);
        }
      }
    }

    // Use controller's own SSIDs (already resolved in controllerConfig)
    // Group by band
    const controllerSsidsByBand = {
      '2.4GHz': ssids.filter(s => s.bands && s.bands.includes('2.4GHz')),
      '5GHz': ssids.filter(s => s.bands && s.bands.includes('5GHz'))
    };

    // Controller's own band settings (txPower, channel, width)
    const controllerBandSettings = wifiConfig;

    for (const [band, bandSsids] of Object.entries(controllerSsidsByBand)) {
      const masterInterface = bandToInterface[band];
      const bandSettings = controllerBandSettings[band] || {};

      if (bandSsids.length === 0) {
        // No SSIDs for this band - disable the master interface
        console.log(`\nDisabling ${masterInterface} (${band}) - no SSIDs configured`);
        try {
          await mt.exec(`${wifiPath} set ${masterInterface} disabled=yes`);
          console.log(`  ✓ Disabled ${masterInterface}`);
        } catch (e) {
          console.log(`  ⚠️  Could not disable ${masterInterface}: ${e.message}`);
        }
        continue;
      }

      // Apply band settings (channel, txPower, width) to master interface
      recordChannelFailure(channelFailures,
        await applyBandSettings(mt, band, masterInterface, bandSettings, wifiPath),
        band, masterInterface);

      // Configure primary SSID on master interface
      const primarySsid = bandSsids[0];
      console.log(`\nConfiguring ${masterInterface} (${band}) with SSID: ${primarySsid.ssid}`);

      recordDeadSsid(wifiProblems, await configureWifiInterface(
        mt, wifiPath, masterInterface, primarySsid, country, bandSettings,
        { pendingMasters }
      ));

      // Create virtual interfaces for additional SSIDs on same band
      for (let i = 1; i < bandSsids.length; i++) {
        const additionalSsid = bandSsids[i];
        const virtualName = `${masterInterface}-ssid${i + 1}`;

        console.log(`\nCreating virtual interface ${virtualName} for SSID: ${additionalSsid.ssid}`);

        try {
          await mt.exec(`${wifiPath} add master-interface=${masterInterface} name="${virtualName}"`);
          console.log(`  ✓ Created virtual interface ${virtualName}`);
        } catch (e) {
          if (e.message.includes('already have') || e.message.includes('exists')) {
            console.log(`  ✓ Virtual interface ${virtualName} already exists`);
          } else {
            console.log(`  ⚠️  Could not create ${virtualName}: ${e.message}`);
            continue;
          }
        }

        // Small delay for interface registration
        await new Promise(resolve => setTimeout(resolve, 300));

        recordDeadSsid(wifiProblems, await configureWifiInterface(
          mt, wifiPath, virtualName, additionalSsid, country, bandSettings
        ));

        // Add virtual interface as bridge port with correct PVID
        // Required for wifi-qcom traffic flow (same as configureLocalCapFallback)
        const vlan = additionalSsid.vlan;
        try {
          await mt.exec(`/interface/bridge/port remove [find interface="${virtualName}"]`);
        } catch (e) {
          // Ignore if not found
        }
        try {
          await mt.exec(`/interface/bridge/port add interface=${virtualName} bridge=bridge pvid=${vlan}`);
          console.log(`  ✓ Added ${virtualName} to bridge with PVID=${vlan}`);
        } catch (e) {
          if (e.message.includes('already')) {
            try {
              await mt.exec(`/interface/bridge/port set [find interface="${virtualName}"] pvid=${vlan}`);
              console.log(`  ✓ Updated ${virtualName} bridge port PVID=${vlan}`);
            } catch (e2) {
              console.log(`  ⚠️  Could not set PVID for ${virtualName}: ${e2.message}`);
            }
          } else {
            console.log(`  ⚠️  Could not add ${virtualName} to bridge: ${e.message}`);
          }
        }
      }
    }

    // Apply channel settings as the FINAL step for all CAP master interfaces
    // This must happen AFTER all virtual interfaces are created, otherwise
    // CAPsMAN operations may reset channel.frequency to auto-select.
    // See: https://github.com/NickBorgers/mikrotik-as-wap-configurator/issues/10
    if (pendingChannelSettings.length > 0) {
      console.log('\n=== Applying Channel Settings ===');
      for (const setting of pendingChannelSettings) {
        try {
          // applyBandSettings() logs its own failures and returns false; it
          // does not throw. Do not print "channel applied" unless it was.
          const ok = await applyBandSettings(mt, setting.band, setting.name, setting.bandSettings, wifiPath);
          if (ok) {
            console.log(`  ✓ ${setting.name}: channel applied`);
          } else {
            console.log(`  ⚠️  ${setting.name}: channel settings were NOT fully applied`);
          }
          recordChannelFailure(channelFailures, ok, setting.band, setting.name);
        } catch (e) {
          console.log(`  ⚠️  ${setting.name}: ${e.message}`);
          channelFailures.push(`${setting.band} channel settings on ${setting.name}: ${e.message}`);
        }
      }
    }

    wifiProblems.push(...(await recheckPendingMasters(mt, pendingMasters)));
    reportDeadSsids(wifiProblems);

    // All independent work is done. Do not print "Complete" over a rejected
    // channel: throw, so the caller counts the device as failed. The catch
    // below closes the session. channelFailures lets the caller tell this
    // apart from a connection error (which it only warns about).
    if (channelFailures.length > 0) {
      console.log('\n========================================');
      console.log(`✗ CAP Interface Configuration finished with ${channelFailures.length} channel failure(s)`);
      console.log('========================================');
      channelFailures.forEach(f => console.log(`  - ${f}`));
      const err = new Error(`channel settings not applied: ${channelFailures.join('; ')}`);
      err.channelFailures = channelFailures;
      throw err;
    }

    console.log('\n========================================');
    console.log('✓ CAP Interface Configuration Complete');
    console.log('========================================\n');

    await mt.close();
    return true;
  } catch (error) {
    // Report what was already found before unwinding, or it is lost.
    reportDeadSsids(wifiProblems);
    console.error('\n✗ CAP Interface Configuration Error:', error.message);
    await mt.close();
    throw error;
  }
}

/**
 * Configure device as CAPsMAN Controller
 * Creates master configurations, provisioning rules, and enables CAPsMAN service
 */
async function configureController(config = {}) {
  const mt = new MikroTikSSH(
    config.host || '192.168.88.1',
    config.username || 'admin',
    config.password || 'admin'
  );

  try {
    await mt.connect();

    console.log('\n========================================');
    console.log('MikroTik CAPsMAN Controller Configuration');
    console.log('========================================\n');

    const ssids = config.ssids || [];
    const capsmanConfig = config.capsman || {};

    if (ssids.length === 0) {
      console.log('⚠️  No SSIDs configured');
      await mt.close();
      return false;
    }

    // Step 0: Set device identity
    await setDeviceIdentity(mt, config);

    // Step 1: Detect WiFi package
    const wifiPackage = await detectWifiPackage(mt);
    if (!wifiPackage) {
      await mt.close();
      return false;
    }

    const capsmanPath = getCapsmanPath(wifiPackage);
    const wifiPath = getWifiPath(wifiPackage);

    // Step 2: Ensure bridge and disable VLAN filtering
    await ensureBridgeInfrastructure(mt);

    // Step 2.5: Configure IGMP snooping
    await configureIgmpSnooping(mt, config.igmpSnooping || false);

    // Step 3: Configure management interfaces
    await configureManagementInterfaces(mt, config);
    await configureDisabledInterfaces(mt, config);

    // Step 4: Enable DHCP client
    await enableDhcpClient(mt);

    // Step 4.5: Configure CAPsMAN VLAN (if specified)
    await configureCapsmanVlan(mt, config);

    // wifi-qcom CAPsMAN Mode (v5.0.0+: wifi-qcom only)
    // wifi-qcom doesn't support configuration/provisioning objects
    // CAP interfaces are configured directly after CAPs connect (Phase 2.5)
    console.log('\n=== CAPsMAN Mode (wifi-qcom) ===');
    console.log('ℹ️  CAP interfaces will be configured after CAPs connect (Phase 2.5).');
    console.log(`ℹ️  SSIDs to configure: ${ssids.map(s => s.ssid).join(', ')}`);
    const wifiConfig = config.wifi || {};

    // Step 7: Enable CAPsMAN service
    console.log('\n=== Enabling CAPsMAN Service ===');
    const certificate = capsmanConfig.certificate || 'auto';
    const requirePeerCert = capsmanConfig.requirePeerCertificate ? 'yes' : 'no';

    try {
      await mt.exec(`${capsmanPath} set enabled=yes ca-certificate=${certificate} require-peer-certificate=${requirePeerCert}`);
      console.log(`✓ CAPsMAN enabled with certificate: ${certificate}`);
      if (capsmanConfig.requirePeerCertificate) {
        console.log('✓ Mutual certificate authentication enabled');
      }
    } catch (e) {
      console.log(`✗ Failed to enable CAPsMAN: ${e.message}`);
    }

    // Step 8: Configure local WiFi interfaces (controller also acts as AP)
    console.log('\n=== Configuring Local WiFi (Controller as AP) ===');
    try {
      await mt.exec(`${wifiPath} set wifi1 configuration.manager=capsman-or-local`);
      await mt.exec(`${wifiPath} set wifi2 configuration.manager=capsman-or-local`);
      console.log('✓ Local WiFi interfaces set to CAPsMAN-managed');
    } catch (e) {
      console.log(`⚠️  Local WiFi config: ${e.message}`);
    }

    // Step 9: Configure Syslog
    await configureSyslog(mt, config);

    // Step 10: Validate CAPsMAN configuration was applied correctly
    console.log('\n=== Validating CAPsMAN Configuration ===');
    const validationErrors = [];

    // Check CAPsMAN is enabled
    try {
      const capsmanStatus = await mt.exec(`${capsmanPath} print`);
      if (!capsmanStatus.includes('enabled: yes') && !capsmanStatus.includes('enabled=yes')) {
        validationErrors.push('CAPsMAN is not enabled');
      } else {
        console.log('✓ CAPsMAN service is enabled');
      }
    } catch (e) {
      validationErrors.push(`Could not verify CAPsMAN status: ${e.message}`);
    }

    // wifi-qcom: No provisioning/configuration objects - CAP interfaces configured in Phase 2.5
    console.log('✓ CAP interfaces will be configured after CAPs connect (Phase 2.5)');
    console.log('  (Run apply-multiple-devices.js for automatic Phase 2.5 configuration)');

    // Report validation results
    if (validationErrors.length > 0) {
      console.log('\n========================================');
      console.log('✗✗✗ CAPsMAN Controller Configuration FAILED ✗✗✗');
      console.log('========================================');
      console.log('\nValidation errors:');
      for (const error of validationErrors) {
        console.log(`  ✗ ${error}`);
      }
      console.log('\nThe controller may not function correctly.');
      console.log('Please review the errors above and fix the configuration.');
      await mt.close();
      throw new Error(`CAPsMAN validation failed: ${validationErrors.join('; ')}`);
    }

    console.log('\n========================================');
    console.log('✓✓✓ CAPsMAN Controller Configuration Complete! ✓✓✓');
    console.log('========================================');
    console.log('\nCAPsMAN is ready to accept CAP connections.');
    console.log('CAPs should connect to this device\'s IP address.');

    await mt.close();
    return true;
  } catch (error) {
    console.error('\n✗ Controller Configuration Error:', error.message);
    await mt.close();
    throw error;
  }
}

/**
 * The `certificate=` argument for `/interface wifi cap set`, or '' when the
 * config does not ask for one. Accepts `capsman.certificate` or the legacy
 * `cap.certificate` (`request`, `none`, or a certificate name).
 *
 * @param {Object} capsmanConfig
 * @param {Object} [legacyCapConfig]
 * @returns {string}
 */
function capCertificateArg(capsmanConfig = {}, legacyCapConfig = {}) {
  const value = capsmanConfig.certificate ?? legacyCapConfig.certificate;
  if (value === undefined || value === null || value === '') return '';
  return `certificate=${must(value, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, 'cap certificate')}`;
}

/**
 * Configure device as CAP (Controlled Access Point)
 * Connects to CAPsMAN controller and receives WiFi configuration
 */
async function configureCap(config = {}) {
  const mt = new MikroTikSSH(
    config.host || '192.168.88.1',
    config.username || 'admin',
    config.password || 'admin'
  );

  try {
    await mt.connect();

    console.log('\n========================================');
    console.log('MikroTik CAP (Controlled Access Point) Configuration');
    console.log('========================================\n');

    // Support unified format (capsman.*) and legacy format (cap.*)
    const capsmanConfig = config.capsman || {};
    const legacyCapConfig = config.cap || {};
    const controllerAddresses = capsmanConfig.controllerAddresses || legacyCapConfig.controllerAddresses || [];

    if (controllerAddresses.length === 0) {
      console.log('✗ No controller addresses specified');
      await mt.close();
      return false;
    }

    // Step 0: Set device identity
    await setDeviceIdentity(mt, config);

    // Step 1: Detect WiFi package
    const wifiPackage = await detectWifiPackage(mt);
    if (!wifiPackage) {
      await mt.close();
      return false;
    }

    const capPath = getCapPath(wifiPackage);
    const wifiPath = getWifiPath(wifiPackage);

    // Step 2: Ensure bridge and disable VLAN filtering
    await ensureBridgeInfrastructure(mt);

    // Step 2.5: Configure IGMP snooping
    await configureIgmpSnooping(mt, config.igmpSnooping || false);

    // Step 3: Configure management interfaces
    await configureManagementInterfaces(mt, config);
    await configureDisabledInterfaces(mt, config);

    // Step 4: Enable DHCP client
    await enableDhcpClient(mt);

    // From here to CAP mode re-enabled, the CAP loses its CAPsMAN session and
    // its radios drop. Concurrent runs space this moment out (stagger gate).
    if (typeof config.beforeRadioDrop === 'function') await config.beforeRadioDrop();

    // Step 4.5: Configure CAPsMAN VLAN (if specified)
    const capsmanVlanIp = await configureCapsmanVlan(mt, config);

    // Step 5: Configure WiFi interfaces for CAPsMAN management
    console.log('\n=== Configuring WiFi Interfaces for CAPsMAN ===');

    const wifiConfig = config.wifi || {};
    const { interface24, interface5 } = await detectRadioLayout(mt);

    // Apply local channel settings (these override controller defaults)
    // A rejected channel is held until the validation step below, so the CAP
    // is still fully configured before the device is reported as failed.
    const channelFailures = [];
    recordChannelFailure(channelFailures,
      await applyBandSettings(mt, '2.4GHz', interface24, wifiConfig['2.4GHz'], wifiPath),
      '2.4GHz', interface24);
    recordChannelFailure(channelFailures,
      await applyBandSettings(mt, '5GHz', interface5, wifiConfig['5GHz'], wifiPath),
      '5GHz', interface5);

    // Set interfaces to CAPsMAN-managed mode
    try {
      await mt.exec(`${wifiPath} set wifi1 configuration.manager=capsman-or-local`);
      await mt.exec(`${wifiPath} set wifi2 configuration.manager=capsman-or-local`);
      console.log('✓ WiFi interfaces set to CAPsMAN-managed mode');
    } catch (e) {
      console.log(`⚠️  Manager mode: ${e.message}`);
    }

    // Step 6: Enable CAP mode
    console.log('\n=== Enabling CAP Mode ===');

    // Resolve FQDNs to IP addresses (RouterOS caps-man-addresses only accepts IPs)
    const dns = require('dns').promises;
    const resolvedAddresses = [];
    for (const addr of controllerAddresses) {
      if (/^\d+\.\d+\.\d+\.\d+$/.test(addr)) {
        resolvedAddresses.push(addr);
        console.log(`✓ Controller IP: ${addr}`);
      } else {
        try {
          const result = await dns.lookup(addr);
          resolvedAddresses.push(result.address);
          console.log(`✓ Resolved ${addr} → ${result.address}`);
        } catch (e) {
          console.log(`⚠️  Could not resolve ${addr}: ${e.message}`);
        }
      }
    }

    if (resolvedAddresses.length === 0) {
      console.log('✗ No valid controller addresses resolved');
      await mt.close();
      return false;
    }

    const addressList = resolvedAddresses.join(',');

    try {
      await mt.exec(`${capPath} set enabled=no`);
    } catch (e) { /* ignore */ }

    try {
      const discoveryInterface = capsmanVlanIp ? 'capsman-vlan' : 'bridge';
      // Enable slaves-static for wifi-qcom to allow local virtual interfaces to be
      // managed by CAPsMAN. Without this, virtual SSIDs don't have data plane traffic.
      // See: https://github.com/NickBorgers/mikrotik-as-wap-configurator/issues/5
      await mt.exec(
        `${capPath} set enabled=yes caps-man-addresses=${addressList} ` +
        `discovery-interfaces=${discoveryInterface} slaves-static=yes`
      );
      console.log(`✓ CAP enabled, connecting to: ${addressList}`);
      console.log(`✓ Discovery interface: ${discoveryInterface}`);
      console.log(`✓ Slaves-static enabled for virtual SSID support`);
    } catch (e) {
      console.log(`✗ Failed to enable CAP: ${e.message}`);
    }

    // Step 6.5: CAP certificate (e.g. `request`). Without it a CAP never asks
    // the controller for a certificate, and a controller with
    // require-peer-certificate=yes rejects it ("empty certificate chain").
    // Separate command so a bad value cannot stop CAP mode being enabled.
    const certificateFailures = [];
    const certArg = capCertificateArg(capsmanConfig, legacyCapConfig);
    if (certArg) {
      try {
        await execStrict(mt, `${capPath} set ${certArg}`);
        console.log(`✓ CAP ${certArg}`);
      } catch (e) {
        console.log(`✗ Could not set CAP ${certArg}: ${e.message}`);
        certificateFailures.push(`CAP ${certArg} not applied: ${e.message}`);
      }
    }

    // Step 7: Configure Syslog
    await configureSyslog(mt, config);

    // Step 8: Validate CAP configuration was applied correctly
    console.log('\n=== Validating CAP Configuration ===');
    const validationErrors = [...channelFailures, ...certificateFailures];

    // Check CAP mode is enabled
    try {
      const capStatus = await mt.exec(`${capPath} print`);
      if (!capStatus.includes('enabled: yes') && !capStatus.includes('enabled=yes')) {
        validationErrors.push('CAP mode is not enabled');
      } else {
        console.log('✓ CAP mode is enabled');
      }

      // Check if connected to controller
      if (capStatus.includes('current-caps-man-address:')) {
        const match = capStatus.match(/current-caps-man-address:\s*(\S+)/);
        if (match && match[1] && match[1] !== '') {
          console.log(`✓ Connected to controller: ${match[1]}`);
        } else {
          console.log('⚠️  CAP enabled but not yet connected to controller (may take a moment)');
        }
      }
    } catch (e) {
      validationErrors.push(`Could not verify CAP status: ${e.message}`);
    }

    // Check WiFi interfaces are in CAP-managed mode
    try {
      const wifiStatus = await mt.exec(`${wifiPath} print detail where name=wifi1 or name=wifi2`);
      if (wifiStatus.includes('manager=capsman') || wifiStatus.includes('.manager=capsman')) {
        console.log('✓ WiFi interfaces set to CAPsMAN-managed mode');
      } else if (wifiStatus.includes('managed by CAPsMAN')) {
        console.log('✓ WiFi interfaces are managed by CAPsMAN');
      } else {
        console.log('⚠️  WiFi interfaces may not be in CAPsMAN-managed mode');
      }
    } catch (e) {
      // Non-fatal - just informational
      console.log(`⚠️  Could not verify WiFi interface mode: ${e.message}`);
    }

    // Report validation results
    if (validationErrors.length > 0) {
      console.log('\n========================================');
      console.log('✗✗✗ CAP Configuration FAILED ✗✗✗');
      console.log('========================================');
      console.log('\nValidation errors:');
      for (const error of validationErrors) {
        console.log(`  ✗ ${error}`);
      }
      console.log('\nThe CAP may not connect to the controller correctly.');
      console.log('Please review the errors above and fix the configuration.');
      await mt.close();
      throw new Error(`CAP validation failed: ${validationErrors.join('; ')}`);
    }

    console.log('\n========================================');
    console.log('✓✓✓ CAP Configuration Complete! ✓✓✓');
    console.log('========================================');
    console.log(`\nCAP will connect to CAPsMAN at: ${addressList}`);
    console.log('WiFi configuration will be received from the controller.');

    await mt.close();
    return true;
  } catch (error) {
    console.error('\n✗ CAP Configuration Error:', error.message);
    await mt.close();
    throw error;
  }
}

/**
 * Configure local WiFi fallback on CAP devices
 * This enables CAPs to continue providing WiFi service even when
 * the CAPsMAN controller is unreachable. Since CAPs use 'capsman-or-local'
 * manager mode, they automatically fall back to local config.
 *
 * @param {Object} capConfig - CAP device configuration
 * @param {string} capConfig.host - CAP hostname/IP
 * @param {string} capConfig.username - SSH username
 * @param {string} capConfig.password - SSH password
 * @param {Object} capConfig.wifi - Per-CAP WiFi settings (txPower, channel per band)
 * @param {Array<Object>} ssids - Deployment-level SSIDs to configure
 * @param {string} country - WiFi country code
 * @returns {Promise<{ok: boolean, channelFailures: string[]}>} - ok is false for any
 *          problem. channelFailures is non-empty only when RouterOS rejected a
 *          channel/radio setting; that is the one failure callers must treat as
 *          fatal. Others (no WiFi package, connection error) stay warnings
 *          because CAPsMAN still serves the CAP.
 */
async function configureLocalCapFallback(capConfig, ssids, country) {
  const wifiProblems = [];
  const channelFailures = [];
  const pendingMasters = [];
  const mt = new MikroTikSSH(
    capConfig.host || '192.168.88.1',
    capConfig.username || 'admin',
    capConfig.password || 'admin'
  );

  try {
    await mt.connect();

    const identity = capConfig.identity || capConfig.host.split('.')[0];
    console.log(`\n--- Configuring Local WiFi Fallback: ${identity} ---`);

    if (!ssids || ssids.length === 0) {
      console.log('⚠️  No SSIDs to configure for local fallback');
      await mt.close();
      return { ok: true, channelFailures };
    }

    // Detect WiFi package
    const wifiPackage = await detectWifiPackage(mt);
    if (!wifiPackage) {
      console.log('✗ Could not detect WiFi package');
      await mt.close();
      return { ok: false, channelFailures };
    }

    const wifiPath = getWifiPath(wifiPackage);

    // Detect radio layout (wifi1 = 2.4GHz or 5GHz depending on device)
    const { interface24, interface5 } = await detectRadioLayout(mt);
    const bandToInterface = {
      '2.4GHz': interface24,
      '5GHz': interface5
    };

    // While the CAP is connected to CAPsMAN the controller operates its radios
    // and these local SSIDs are idle by design, so `running` cannot pass.
    // Skip that check then (it cost the full retry budget per SSID). When the
    // CAP is NOT connected, the local config is what is on the air: check it.
    let standby = false;
    try {
      standby = capConnected(await mt.exec(`${getCapPath(wifiPackage)} print`));
    } catch (e) { /* unknown: keep the check */ }
    if (standby) {
      console.log('ℹ️  CAP is connected to CAPsMAN: local fallback SSIDs are idle by design, not checking that they run');
    }
    const upOptions = standby ? { standby: true } : { pendingMasters };

    // Clean up old datapaths and virtual interfaces for idempotency
    console.log('\n=== Cleaning Up Old Local Configurations ===');

    // Remove datapaths first (to avoid "in use" errors)
    const datapathPath = `${wifiPath}/datapath`;
    try {
      const datapaths = await mt.exec(`${datapathPath} print terse where name~"wifi"`);
      if (datapaths && datapaths.trim()) {
        await mt.exec(`${datapathPath} remove [find name~"wifi"]`);
        console.log('✓ Removed old WiFi datapaths');
      } else {
        console.log('✓ No datapaths to remove');
      }
    } catch (e) {
      if (e.message.includes('no such') || e.message.includes('not found')) {
        console.log('✓ No datapaths to remove');
      } else {
        console.log(`⚠️  Could not remove datapaths: ${e.message}`);
      }
    }

    // Remove virtual WiFi interfaces
    try {
      const virtualInterfaces = await mt.exec(`${wifiPath} print terse where master-interface`);
      if (virtualInterfaces && virtualInterfaces.trim()) {
        await mt.exec(`${wifiPath} remove [find master-interface]`);
        console.log('✓ Removed old virtual WiFi interfaces');
      } else {
        console.log('✓ No virtual interfaces to remove');
      }
    } catch (e) {
      if (e.message.includes('no such') || e.message.includes('not found')) {
        console.log('✓ No virtual interfaces to remove');
      } else {
        console.log(`⚠️  Could not remove virtual interfaces: ${e.message}`);
      }
    }

    // Group SSIDs by band
    const ssidsByBand = {
      '2.4GHz': ssids.filter(s => s.bands && s.bands.includes('2.4GHz')),
      '5GHz': ssids.filter(s => s.bands && s.bands.includes('5GHz'))
    };

    // Configure WiFi interfaces
    console.log('\n=== Configuring Local WiFi Interfaces ===');

    const wifiConfig = capConfig.wifi || {};

    for (const [band, bandSsids] of Object.entries(ssidsByBand)) {
      if (bandSsids.length === 0) continue;

      const masterInterface = bandToInterface[band];
      const bandSettings = wifiConfig[band] || {};

      // Apply band settings (channel, txPower) to master interface
      recordChannelFailure(channelFailures,
        await applyBandSettings(mt, band, masterInterface, bandSettings, wifiPath),
        band, masterInterface);

      // Configure primary SSID on master interface
      const primarySsid = bandSsids[0];
      console.log(`\nConfiguring ${masterInterface} (${band}) with SSID: ${primarySsid.ssid}`);

      recordDeadSsid(wifiProblems, await configureWifiInterface(
        mt, wifiPath, masterInterface, primarySsid, country, bandSettings,
        upOptions
      ));

      // Create virtual interfaces for additional SSIDs on same band
      for (let i = 1; i < bandSsids.length; i++) {
        const additionalSsid = bandSsids[i];
        const virtualName = `${masterInterface}-ssid${i + 1}`;

        console.log(`\nCreating virtual interface ${virtualName} for SSID: ${additionalSsid.ssid}`);

        try {
          await mt.exec(`${wifiPath} add master-interface=${masterInterface} name="${virtualName}"`);
          console.log(`  ✓ Created virtual interface ${virtualName}`);
        } catch (e) {
          if (e.message.includes('already have') || e.message.includes('exists')) {
            console.log(`  ✓ Virtual interface ${virtualName} already exists`);
          } else {
            console.log(`  ⚠️  Could not create ${virtualName}: ${e.message}`);
            continue;
          }
        }

        // Small delay for interface registration
        await new Promise(resolve => setTimeout(resolve, 300));

        recordDeadSsid(wifiProblems, await configureWifiInterface(
          mt, wifiPath, virtualName, additionalSsid, country, bandSettings,
          standby ? upOptions : {}
        ));

        // Add virtual interface as bridge port with correct PVID
        // This is required for wifi-qcom CAPsMAN "traffic processing on CAP" mode.
        // Without this, virtual SSID traffic doesn't bridge properly.
        // See: https://github.com/NickBorgers/mikrotik-as-wap-configurator/issues/5
        const vlan = additionalSsid.vlan;
        try {
          // Remove existing bridge port if present (for idempotency)
          await mt.exec(`/interface/bridge/port remove [find interface="${virtualName}"]`);
        } catch (e) {
          // Ignore if not found
        }
        try {
          await mt.exec(`/interface/bridge/port add interface=${virtualName} bridge=bridge pvid=${vlan}`);
          console.log(`  ✓ Added ${virtualName} to bridge with PVID=${vlan}`);
        } catch (e) {
          if (e.message.includes('already')) {
            // Update PVID on existing port
            try {
              await mt.exec(`/interface/bridge/port set [find interface="${virtualName}"] pvid=${vlan}`);
              console.log(`  ✓ Updated ${virtualName} bridge port PVID=${vlan}`);
            } catch (e2) {
              console.log(`  ⚠️  Could not set PVID for ${virtualName}: ${e2.message}`);
            }
          } else {
            console.log(`  ⚠️  Could not add ${virtualName} to bridge: ${e.message}`);
          }
        }
      }
    }

    // Disable unused bands
    for (const [band, bandSsids] of Object.entries(ssidsByBand)) {
      if (bandSsids.length === 0) {
        const masterInterface = bandToInterface[band];
        try {
          await mt.exec(`${wifiPath} set ${masterInterface} disabled=yes`);
          console.log(`✓ Disabled ${masterInterface} (${band}) - no SSIDs configured`);
        } catch (e) {
          console.log(`⚠️  Could not disable ${masterInterface}: ${e.message}`);
        }
      }
    }

    // After configuring local interfaces, restart CAP mode to force CAPsMAN rebind.
    // CAPsMAN needs to rebind to the newly created/updated local static interfaces.
    // Without this, virtual interfaces remain "Inactive" and traffic doesn't flow.
    // See: https://github.com/NickBorgers/mikrotik-as-wap-configurator/issues/5
    console.log('\n=== Restarting CAP Mode for CAPsMAN Rebind ===');

    const capPath = getCapPath(wifiPackage);

    try {
      // Concurrent runs space out the moment radios drop (see stagger gate).
      if (typeof capConfig.beforeRadioDrop === 'function') await capConfig.beforeRadioDrop();
      console.log('  Disabling CAP mode...');
      await mt.exec(`${capPath} set enabled=no`);
      await new Promise(r => setTimeout(r, 2000));

      console.log('  Re-enabling CAP mode with slaves-static=yes...');
      await mt.exec(`${capPath} set enabled=yes slaves-static=yes`);

      // Wait for CAPsMAN to rebind virtual interfaces
      console.log('  Waiting for CAPsMAN to rebind virtual interfaces...');
      // CAPs run this concurrently, so a longer budget costs little wall time.
      const maxWaitMs = 30000;
      const checkIntervalMs = 2000;
      let elapsed = 0;
      let boundCount = 0;

      while (elapsed < maxWaitMs) {
        await new Promise(r => setTimeout(r, checkIntervalMs));
        elapsed += checkIntervalMs;

        // Check how many virtual interfaces are bound
        const wifiStatus = await mt.exec(`${wifiPath} print where master-interface`);
        boundCount = (wifiStatus.match(/managed by CAPsMAN/g) || []).length;
        const totalVirtual = wifiStatus.trim().split('\n').filter(l => l.includes('ssid')).length;

        if (boundCount > 0) {
          console.log(`  ✓ CAPsMAN rebind successful: ${boundCount} virtual interface(s) bound`);
          break;
        }

        console.log(`  ... waiting (${elapsed/1000}s) - ${boundCount}/${totalVirtual} interfaces bound`);
      }

      if (boundCount === 0) {
        console.log('  ⚠️  CAPsMAN rebind timeout - virtual interfaces may not be active yet');
        console.log('      Clients should still work once CAPsMAN completes provisioning');
      }
    } catch (e) {
      console.log(`  ⚠️  CAP restart warning: ${e.message}`);
    }

    wifiProblems.push(...(await recheckPendingMasters(mt, pendingMasters)));
    reportDeadSsids(wifiProblems);

    // Independent work is done. A rejected channel/radio setting is reported
    // in channelFailures; callers treat ONLY that as a device failure.
    if (channelFailures.length > 0) {
      console.log(`\n✗ Local WiFi fallback for ${identity} finished with channel failure(s):`);
      channelFailures.forEach(f => console.log(`  - ${f}`));
      await mt.close();
      return { ok: false, channelFailures };
    }

    console.log(`\n✓ Local WiFi fallback configured for ${identity}`);

    await mt.close();
    return { ok: true, channelFailures };
  } catch (error) {
    // Report what was already found before unwinding, or it is lost.
    reportDeadSsids(wifiProblems);
    console.error(`\n✗ Local WiFi Fallback Error for ${capConfig.host}: ${error.message}`);
    await mt.close();
    return { ok: false, channelFailures };  // Non-fatal - continue with other CAPs
  }
}

module.exports = {
  configureController,
  configureCap,
  configureCapInterfacesOnController,
  configureLocalCapFallback,
  waitForCapsOnController,
  capCertificateArg
};
