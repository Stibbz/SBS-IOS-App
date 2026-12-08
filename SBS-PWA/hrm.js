/* ============================================================================
   Heart-rate monitor support (Polar H10 and any standard BLE HR strap)
   ----------------------------------------------------------------------------
   Reads the Bluetooth SIG Heart Rate Service (0x180D), characteristic
   Heart Rate Measurement (0x2A37). The Polar H10 implements this service and
   also reports RR intervals, which lets us compute RMSSD for a readiness
   reading before the session.

   PLATFORM REALITY, stated plainly because it changes how this gets used:

     * iOS Safari does NOT implement Web Bluetooth, and neither does a
       home-screen PWA on iOS. There is no workaround from a web page.
     * It DOES work on iOS in Bluefy (free, App Store) and WebBLE, which are
       WebKit browsers that add a Web Bluetooth bridge. Open the app there to
       use the strap.
     * Apple Watch heart rate is not exposed to web pages on any browser.
     * AirPods Pro 3 DO have in-ear heart-rate sensors, but the readings go to
       the iPhone and land in HealthKit. HealthKit has no web API, so a browser
       cannot read them; and the phone cannot Web-Bluetooth to itself. They
       feed native apps and the Fitness app, not this one.
       https://support.apple.com/123184
     * Web Bluetooth also needs a secure context (https: or localhost) and a
       real user gesture to start the device chooser.

   When no strap is available the app falls back to fixed rest targets, so
   every feature below degrades rather than breaking.
   ========================================================================= */

'use strict';

const HR_SERVICE = 0x180D;
const HR_MEASUREMENT = 0x2A37;
const BATTERY_SERVICE = 0x180F;
const BATTERY_LEVEL = 0x2A19;

/** Is a strap reachable from this browser at all? */
function bluetoothAvailability() {
  const secure = typeof window !== 'undefined' && window.isSecureContext;
  const hasApi = typeof navigator !== 'undefined' && !!navigator.bluetooth;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const iOSish = /iPad|iPhone|iPod/.test(ua)
    || (/Macintosh/.test(ua) && typeof document !== 'undefined' && 'ontouchend' in document);

  if (hasApi && secure) return { usable: true, reason: null, iOSish };
  if (hasApi && !secure) {
    return {
      usable: false, iOSish,
      reason: 'Web Bluetooth needs an https page. Open this app over https (or from localhost).'
    };
  }
  if (iOSish) {
    return {
      usable: false, iOSish,
      reason: 'iOS Safari has no Web Bluetooth. Open this page in Bluefy (App Store) to connect the H10. '
            + 'Rest timers and all logging work fine without it.'
    };
  }
  return {
    usable: false, iOSish,
    reason: 'This browser has no Web Bluetooth. Rest timers and logging still work.'
  };
}

/* --------------------------------------------------------------------------
   Parsing
   Flags byte: bit0 = HR value is uint16 (else uint8)
               bit1 = sensor contact supported
               bit2 = sensor contact detected
               bit3 = energy expended field present
               bit4 = RR interval field(s) present
   RR intervals are in units of 1/1024 s.
   -------------------------------------------------------------------------- */
function parseHeartRate(dataView) {
  const flags = dataView.getUint8(0);
  const sixteenBit = (flags & 0x01) !== 0;
  let offset = 1;

  const bpm = sixteenBit
    ? dataView.getUint16(offset, true)
    : dataView.getUint8(offset);
  offset += sixteenBit ? 2 : 1;

  const contactSupported = (flags & 0x02) !== 0;
  const contactDetected = (flags & 0x04) !== 0;

  if (flags & 0x08) offset += 2; // energy expended, skipped

  const rr = [];
  if (flags & 0x10) {
    while (offset + 1 < dataView.byteLength) {
      rr.push((dataView.getUint16(offset, true) / 1024) * 1000); // ms
      offset += 2;
    }
  }

  return {
    bpm,
    rr,
    contact: contactSupported ? contactDetected : null,
    at: Date.now()
  };
}

/**
 * RMSSD over a list of RR intervals in ms - the standard short-window HRV
 * measure. Needs a still, quiet recording to mean anything; it is used here
 * only for a coarse pre-session readiness reading.
 */
function rmssd(rrIntervals) {
  const rr = rrIntervals.filter((v) => v > 300 && v < 2000);
  if (rr.length < 10) return null;
  let sum = 0;
  let n = 0;
  for (let i = 1; i < rr.length; i++) {
    const diff = rr[i] - rr[i - 1];
    // Drop obvious ectopic/artefact jumps.
    if (Math.abs(diff) > 300) continue;
    sum += diff * diff;
    n++;
  }
  if (n < 5) return null;
  return Math.sqrt(sum / n);
}

/* --------------------------------------------------------------------------
   Rest recommendation
   -------------------------------------------------------------------------- */

/**
 * How far heart rate must fall before the next set, as a fraction of the rise
 * this set produced. 0.25 means "come back down 75% of the way to resting".
 *
 * Heavier, more systemic work gets a stricter (lower) fraction and a longer
 * floor, because incomplete recovery there costs reps on the rep-out set,
 * which is the signal the whole SBS training-max loop runs on.
 *
 * ---------------------------------------------------------------------------
 * These are the numbers worth tuning to how you actually train - see the
 * note in the README about adjusting them.
 * ---------------------------------------------------------------------------
 */
const REST_POLICY = {
  // kind -> { recoverTo, minSec, maxSec, defaultSec }
  mainCompound: { recoverTo: 0.25, minSec: 150, maxSec: 330, defaultSec: 210 },
  auxiliary: { recoverTo: 0.30, minSec: 110, maxSec: 260, defaultSec: 160 },
  repout: { recoverTo: 0.20, minSec: 180, maxSec: 360, defaultSec: 240 },
  accessory: { recoverTo: 0.40, minSec: 60, maxSec: 180, defaultSec: 90 }
};

function policyFor(setContext) {
  const { exerciseKind, setKind } = setContext;
  if (setKind === 'repout') return REST_POLICY.repout;
  if (exerciseKind === 'main') return REST_POLICY.mainCompound;
  if (exerciseKind === 'aux') return REST_POLICY.auxiliary;
  return REST_POLICY.accessory;
}

/**
 * Target heart rate to resume at.
 * @param {number} hrPeak Highest bpm seen during the set just finished.
 * @param {number} hrRest Resting bpm (measured or configured).
 * @param {number} recoverTo Fraction of the rise still allowed to remain.
 */
function resumeHeartRate(hrPeak, hrRest, recoverTo) {
  if (!hrPeak || !hrRest || hrPeak <= hrRest) return null;
  return Math.round(hrRest + recoverTo * (hrPeak - hrRest));
}

/**
 * Decide whether to call the rest over, given live heart rate.
 *
 * Returns a verdict rather than just a boolean so the UI can explain itself,
 * which matters when the app overrides a number the lifter is watching.
 *
 * @param {object} o
 * @param {number} o.elapsedSec Seconds rested so far.
 * @param {number|null} o.hrNow Current bpm, or null when no strap.
 * @param {number|null} o.hrPeak Peak bpm during the set.
 * @param {number|null} o.hrRest Resting bpm.
 * @param {object} o.setContext { exerciseKind, setKind }
 */
function evaluateRest(o) {
  const { elapsedSec, hrNow, hrPeak, hrRest, setContext } = o;
  const policy = policyFor(setContext);

  // No usable heart-rate data: plain timer against the fixed default.
  if (!hrNow || !hrPeak || !hrRest || hrPeak <= hrRest) {
    return {
      mode: 'timer',
      targetSec: policy.defaultSec,
      resumeAt: null,
      ready: elapsedSec >= policy.defaultSec,
      reason: elapsedSec >= policy.defaultSec
        ? 'Rest target reached.'
        : `Resting to ${formatSec(policy.defaultSec)} (no strap data).`
    };
  }

  const resumeAt = resumeHeartRate(hrPeak, hrRest, policy.recoverTo);
  const recovered = hrNow <= resumeAt;

  if (elapsedSec < policy.minSec) {
    return {
      mode: 'hr',
      targetSec: policy.minSec,
      resumeAt,
      ready: false,
      reason: recovered
        ? `Heart rate is down, but holding the ${formatSec(policy.minSec)} minimum.`
        : `${hrNow} bpm, waiting for ${resumeAt} bpm.`
    };
  }
  if (recovered) {
    return {
      mode: 'hr',
      targetSec: elapsedSec,
      resumeAt,
      ready: true,
      reason: `Recovered to ${hrNow} bpm. Go.`
    };
  }
  if (elapsedSec >= policy.maxSec) {
    return {
      mode: 'hr',
      targetSec: policy.maxSec,
      resumeAt,
      ready: true,
      reason: `${formatSec(policy.maxSec)} cap reached at ${hrNow} bpm. Go anyway.`
    };
  }
  return {
    mode: 'hr',
    targetSec: policy.maxSec,
    resumeAt,
    ready: false,
    reason: `${hrNow} bpm, waiting for ${resumeAt} bpm.`
  };
}

function formatSec(total) {
  const m = Math.floor(total / 60);
  const s = Math.round(total % 60);
  return m ? `${m}:${String(s).padStart(2, '0')}` : `${s}s`;
}

/* --------------------------------------------------------------------------
   Connection
   -------------------------------------------------------------------------- */
class HeartRateMonitor {
  constructor() {
    this.device = null;
    this.characteristic = null;
    this.connected = false;
    this.lastSample = null;
    this.battery = null;
    this.listeners = new Set();
    this._onNotify = this._onNotify.bind(this);
    this._onDisconnect = this._onDisconnect.bind(this);
  }

  onSample(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit(event) {
    for (const fn of this.listeners) {
      try { fn(event); } catch (err) { console.error(err); }
    }
  }

  /** Must be called from a click handler: the chooser needs a user gesture. */
  async connect() {
    const availability = bluetoothAvailability();
    if (!availability.usable) throw new Error(availability.reason);

    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [HR_SERVICE] }],
      optionalServices: [BATTERY_SERVICE]
    });
    this.device.addEventListener('gattserverdisconnected', this._onDisconnect);

    const server = await this.device.gatt.connect();
    const service = await server.getPrimaryService(HR_SERVICE);
    this.characteristic = await service.getCharacteristic(HR_MEASUREMENT);
    await this.characteristic.startNotifications();
    this.characteristic.addEventListener('characteristicvaluechanged', this._onNotify);
    this.connected = true;

    // Battery is advisory; a strap that does not expose it is still fine.
    try {
      const batteryService = await server.getPrimaryService(BATTERY_SERVICE);
      const level = await batteryService.getCharacteristic(BATTERY_LEVEL);
      this.battery = (await level.readValue()).getUint8(0);
    } catch { /* not exposed */ }

    this._emit({ type: 'connected', name: this.device.name, battery: this.battery });
    return { name: this.device.name, battery: this.battery };
  }

  async disconnect() {
    try {
      if (this.characteristic) {
        this.characteristic.removeEventListener('characteristicvaluechanged', this._onNotify);
        await this.characteristic.stopNotifications().catch(() => {});
      }
      if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    } finally {
      this.connected = false;
      this.characteristic = null;
      this._emit({ type: 'disconnected' });
    }
  }

  _onNotify(event) {
    const sample = parseHeartRate(event.target.value);
    this.lastSample = sample;
    this._emit({ type: 'sample', sample });
  }

  _onDisconnect() {
    this.connected = false;
    this.characteristic = null;
    this._emit({ type: 'disconnected' });
  }

  /** Reconnect without the chooser, e.g. after the strap drops out of range. */
  async reconnect() {
    if (!this.device) throw new Error('No strap paired yet in this session.');
    const server = await this.device.gatt.connect();
    const service = await server.getPrimaryService(HR_SERVICE);
    this.characteristic = await service.getCharacteristic(HR_MEASUREMENT);
    await this.characteristic.startNotifications();
    this.characteristic.addEventListener('characteristicvaluechanged', this._onNotify);
    this.connected = true;
    this._emit({ type: 'connected', name: this.device.name, battery: this.battery });
  }
}

const SBSHrm = {
  HeartRateMonitor,
  bluetoothAvailability,
  parseHeartRate,
  rmssd,
  evaluateRest,
  resumeHeartRate,
  policyFor,
  REST_POLICY,
  formatSec
};

if (typeof window !== 'undefined') window.SBSHrm = SBSHrm;
if (typeof module !== 'undefined' && module.exports) module.exports = SBSHrm;
