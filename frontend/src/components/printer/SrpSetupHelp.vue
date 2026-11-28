<script setup>
// What has to be set up on a BIXOLON SRP-S300 itself (QuickIMS cannot change these settings).
// Sources: SRP-S300 User's Manual V2.01 (3-3 loading paper p.25, 3-5 partitions p.27, 4-2 DIP switch 2 and
// print density p.33-34, 5 self-test / VMSM p.35-37, linerless note p.42) and BIXOLON Network Connection
// Manual V1.04 (3-2 back of the printer p.7-10, 4-2 network settings printout p.14-17, Inactivity Time p.55).
defineProps({ open: { type: Boolean, default: false } })
</script>

<template>
  <details class="card srp-help" :open="open" data-testid="srp-setup-help">
    <summary><strong>SRP-S300 setup (done on the printer, not in QuickIMS)</strong></summary>
    <div class="srp-help-body small">
      <h4>40 mm roll</h4>
      <ul>
        <li>Mount both partitions at <strong>Positions #1 and #2</strong>. After narrower paper, do not go back to wider paper: the platen roller wears unevenly.</li>
        <li>When a roll is loaded the printer feeds about 70 mm, detects black marks or plain paper, and cuts. That piece stays blank.</li>
        <li>The model code on the printer's model label tells the variant: L or T = linerless (sticky), LX or TX = linerless extreme, R = receipt paper only. T and TX have a taken sensor: use <em>Cut: Partial</em>.</li>
      </ul>
      <h4>Linerless paper</h4>
      <ul>
        <li>Turn on <strong>Head-lock Auto-Release</strong> (VMSM item 9, User's Manual chapter 5). BIXOLON recommends it so the paper does not stick to the platen roller.</li>
        <li>If the printer was off for more than a day, open the cover and put the paper in again.</li>
      </ul>
      <h4>Darkness and label length</h4>
      <ul>
        <li>Darkness: DIP switches 2-5 to 2-7 (6 levels, level 1 is the default, level 6 the darkest) or the memory switches in BIXOLON Utility (18 levels). Darker levels print more slowly. DIP switches are read when the printer is switched on.</li>
        <li><strong>Back-Feeding Mode</strong> (BIXOLON Utility) shortens the blank paper at the top of each label.</li>
        <li>If labels come out shorter than designed, turn off <strong>Paper Save Mode</strong> in BIXOLON Utility.</li>
      </ul>
      <h4>Which connection does it have? Look at the back</h4>
      <ul>
        <li>Network socket (RJ45) and a <em>Function</em> key: Ethernet card IFJ-E. Use <em>network</em>.</li>
        <li>A card with a USB / Ethernet switch: IFJ-EL. Switched to Ethernet it works on the network (switch it only while the printer is off; the printer's own USB port is then off).</li>
        <li>Only a USB socket: no network card. Use <em>USB on the QuickIMS server</em> or <em>USB on this computer</em>.</li>
      </ul>
      <h4>Network</h4>
      <ul>
        <li>Network settings printout - IFJ-E: press the Function key after the printer has started (in DHCP mode without an address, hold it about 10 seconds after switching on). IFJ-EL and Wi-Fi: open the cover after start-up, hold FEED for 5 seconds, close the cover (5 beeps), then press FEED once short and once long for <em>1: LAN Information Print</em> (Wi-Fi card: three short presses and one long for <em>3: WLAN Information Print</em>).</li>
        <li>The factory setting is DHCP. Reserve the printer's address in the router (DHCP reservation) so QuickIMS always finds it.</li>
        <li>The printer serves one computer at a time. If several computers print to it, set <strong>Inactivity Time</strong> (for example 5 seconds) on the printer's web page or with Net Configuration Tool.</li>
      </ul>
      <h4>Then in QuickIMS</h4>
      <ul>
        <li>Administration → Printers → <strong>Calibrate</strong>: QuickIMS prints an alignment frame, you measure the blank paper left and right of it, and QuickIMS centers the labels on the roll. Until then the printer list shows it as <em>not calibrated</em>.</li>
      </ul>
      <p class="muted mb0">The printer's own printouts (self-test, VMSM menu, network settings) do not know about the 40 mm partitions, so part of them may print beside the paper. QuickIMS never prints outside the printable width set here.</p>
    </div>
  </details>
</template>

<style scoped>
.srp-help summary { cursor: pointer; }
.srp-help-body { margin-top: 0.6rem; }
.srp-help-body h4 { margin: 0.8rem 0 0.25rem; font-size: 0.92rem; }
.srp-help-body h4:first-child { margin-top: 0; }
.srp-help-body ul { margin: 0 0 0.25rem; padding-left: 1.2rem; }
.srp-help-body li { margin-bottom: 0.2rem; }
</style>
