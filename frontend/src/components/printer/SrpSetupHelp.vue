<script setup>
// What has to be set up on a BIXOLON SRP-S300 itself (QuickIMS cannot change these settings). Page numbers as printed.
// - SRP-S300 User's Manual V2.01: 2-2 the back of the printer with each interface card p.13-19 (USB only: blank cover
//   p.13, Ethernet p.14, serial 25-pin p.15, parallel 36-pin p.16, WLAN p.17, Bluetooth p.18, Powered USB p.19), drawer
//   kick-out port "DK" (+24 V, no telephone line) p.20, loading paper / black mark mode p.25, partitions p.27, DIP
//   switch 2 (2-2 black mark sensor) and print density p.33-34, self-test / VMSM (items 2, 3, 7, 9) p.35-37,
//   linerless note p.42.
// - Network Connection Manual V1.04: web page over HTTPS with a self-signed certificate (browser warning) p.6, cards
//   p.7-11, Infrastructure / Soft AP p.13, network settings printout p.14-18, factory reset p.43 and values p.51,
//   Inactivity Time p.55. Wi-Fi Connection Manual EU RED Rev 1.00: HTTPS by default p.3, https://[IP], the browser
//   warning and the factory login (then a new password) p.7, Wireless -> infrastructure p.8.
// - Unified POS Utility Manual Rev 1.11: Setting method (DIP / memory switch) p.7, Black Mark cut position p.8.
//   BIXOLON Utility for Android V1.35: Switch setting, Black Mark cut position p.13.
// - Oracle SRP-S300 Thermal Printer Installation Guide G25957-02: its VMSM list ends at item 7 (older firmware).
// - Web Print SDK for Windows V1.27 3-3-1 p.15: a printer on a COM port (serial, Bluetooth).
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
        <li>A roll with black marks on the back puts the printer in black mark mode. Then <strong>Black Mark Cut Position</strong> (VMSM item 7; <em>Black Mark cut position</em> in Unified POS Utility or BIXOLON Utility for Android) decides whether each cut is made at the normal cutting position or after feeding to the black mark. For QuickIMS labels choose the normal position, or switch the black mark sensor off with DIP switch 2-2 ON (SRP-S300L/T; read when the printer is switched on).</li>
        <li>The model code on the printer's model label tells the variant: L or T = linerless (sticky), LX or TX = linerless extreme, R = receipt paper only. T and TX have a taken sensor: use <em>Cut: Partial</em>.</li>
      </ul>
      <h4>Linerless paper</h4>
      <ul>
        <li>Turn on <strong>Head-lock Auto-Release</strong> (VMSM item 9, User's Manual p.37) if the VMSM list your printer prints has item 9: older firmware may not have it (Oracle's SRP-S300 guide lists items only up to 7). Select it with 9 short presses of FEED, then hold FEED for 1 second; the setting is stored when you leave with <em>0: Exit and Reboot Printer</em>. BIXOLON recommends it so the paper does not stick to the platen roller.</li>
        <li>If the printer was off for more than a day, open the cover and put the paper in again.</li>
      </ul>
      <h4>Darkness and label length</h4>
      <ul>
        <li>Darkness: DIP switches 2-5 to 2-7 (6 levels, level 1 is the default, level 6 the darkest) or 18 memory switch levels (VMSM items 2 and 3, or a BIXOLON utility). The printer uses one or the other: <em>Setting method</em> (DIP Switch / Memory Switch) in Unified POS Utility or <em>Switch setting</em> in BIXOLON Utility for Android chooses which, so if a change has no effect, check that setting. Darker levels print more slowly. DIP switches are read when the printer is switched on.</li>
        <li><strong>Back-Feeding Mode</strong> (BIXOLON Utility) shortens the blank paper at the top of each label.</li>
        <li>If labels come out shorter than designed, turn off <strong>Paper Save Mode</strong> in BIXOLON Utility.</li>
      </ul>
      <h4>Which connection does it have? Look at the back</h4>
      <ul>
        <li>Network socket (RJ45) and a <em>Function</em> key on the interface card: Ethernet card IFJ-E. Use <em>Network</em>.</li>
        <li>Network socket and a USB / Ethernet switch on the card: IFJ-EL. Switched to Ethernet it works on the network (switch it only while the printer is off; the printer's own USB socket is then off).</li>
        <li>A card with no socket: Wi-Fi card IFJ-WDa (use <em>Network</em> once it is on your Wi-Fi, see below) or Bluetooth card (QuickIMS has no Bluetooth connection: use USB). A printer with USB only has a blank cover there instead.</li>
        <li>Wide 25-pin socket: serial card; 36-pin socket: parallel card. QuickIMS cannot send to these: use the printer's USB socket. On Windows, Web Print SDK can also add a serial printer on its COM port (not tested with QuickIMS).</li>
        <li>Powered USB card: the normal USB socket does not work then; USB goes only through the Powered USB socket.</li>
        <li>The small 6-pin socket marked <strong>DK</strong> next to USB is the cash drawer port, on every SRP-S300. It is not a network socket: it carries +24 V, so never plug a telephone cable into it.</li>
        <li>Only USB (and DK): no network card. Use <em>USB on the QuickIMS server</em> or <em>USB on this computer</em>.</li>
      </ul>
      <h4>Network</h4>
      <ul>
        <li>Network settings printout - IFJ-E: press the Function key after the printer has started (in DHCP mode without an address, hold it about 10 seconds after switching on). IFJ-EL and Wi-Fi: open the cover after start-up, hold FEED for 5 seconds, close the cover (5 beeps), then press FEED once short and once long for <em>1: LAN Information Print</em> (Wi-Fi card: three short presses and one long for <em>3: WLAN Information Print</em>).</li>
        <li>Ethernet card: the factory setting is DHCP, port 9100. An IFJ-EL with card firmware V01.02 or older is reset to the fixed address 192.168.192.123 instead: give it an address in your network with Net Configuration Tool.</li>
        <li>Wi-Fi card: from the factory it is its own access point (<strong>Soft AP</strong>: network PRINTER_ plus part of its MAC address, printer at 192.168.1.1), not on your Wi-Fi. Switch it to <strong>Infrastructure</strong> mode with your Wi-Fi's name and password first: over a USB cable with Net Configuration Tool or BIXOLON Utility, or join its network and open the printer's web page at <strong>https://192.168.1.1</strong> (with https://). The page uses the printer's own certificate, so the browser warns first: choose <em>Advanced</em>, then proceed. Log in with admin / password (factory setting; the page may ask for a new password first), then <em>Wireless</em> → <em>infrastructure</em>; it takes effect after the printer restarts.</li>
        <li>Then reserve the printer's address in the router (DHCP reservation) so QuickIMS always finds it.</li>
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
