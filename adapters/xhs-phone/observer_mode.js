'use strict';

const LSPOSED_DEFAULT_PORT = 27044;
const VALID_OBSERVER_MODES = Object.freeze(['frida', 'lsposed']);

const fail = (code) => Object.assign(Error(code), { code, scope: 'device' });

function validateObserverMode(mode) {
  if (typeof mode !== 'string') throw fail('INVALID_OBSERVER_MODE');
  const normalized = mode.trim().toLowerCase();
  if (!VALID_OBSERVER_MODES.includes(normalized)) throw fail('INVALID_OBSERVER_MODE');
  return normalized;
}

function parseObserverDevices(raw) {
  const map = new Map();
  if (raw === undefined || raw === null) return map;
  const text = String(raw).trim();
  if (!text) return map;
  for (const part of text.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const sep = entry.lastIndexOf(':');
    if (sep <= 0 || sep === entry.length - 1) throw fail('INVALID_OBSERVER_MODE');
    const entrySerial = entry.slice(0, sep).trim();
    const entryMode = entry.slice(sep + 1).trim();
    if (!entrySerial) throw fail('INVALID_OBSERVER_MODE');
    map.set(entrySerial, validateObserverMode(entryMode));
  }
  return map;
}

function resolvePhoneObserverMode(serial, env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const perDevice = parseObserverDevices(source.CRAWLER_PHONE_OBSERVER_DEVICES);
  const globalRaw = source.CRAWLER_PHONE_OBSERVER;
  const globalMode =
    globalRaw !== undefined && globalRaw !== null && String(globalRaw).trim() !== ''
      ? validateObserverMode(String(globalRaw))
      : null;
  const key = typeof serial === 'string' ? serial.trim() : '';
  if (key && perDevice.has(key)) return perDevice.get(key);
  if (globalMode) return globalMode;
  return 'frida';
}

module.exports = {
  LSPOSED_DEFAULT_PORT,
  VALID_OBSERVER_MODES,
  validateObserverMode,
  resolvePhoneObserverMode,
};
