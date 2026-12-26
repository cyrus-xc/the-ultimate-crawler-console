'use strict';
// The five permanent red lines as code. Every adb call, service call and directive file of a
// playbook passes through here, so a wrong playbook is refused before it acts:
//   1 no tap on a login, CAPTCHA, verification or restriction screen
//   2 no change to pacing, caps, speed or brakes
//   3 no database schema change and no deploy (nothing below can reach either)
//   4 no message or post, and no activity approval
//   5 no `adb kill-server`; one phone at a time, by serial
const { isSafeDismissLabel, tapBlock, parseDismissBox } = require('../watcher/vision_triage');

const refuse = (code, detail = '') => { throw Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code, redLine: true }); };

const SERIAL = /^[\w.:-]{1,64}$/;
const BATTERY = '/sys/class/power_supply/battery';
// Every shell command a playbook can run, word for word. Nothing from the model gets in.
const SHELL = Object.freeze({
  observerList: "su -c 'pgrep -l ^xhs-lab-frida-'",
  observerStop: "su -c 'pkill -9 ^xhs-lab-frida-'",
  appStop: 'am force-stop com.xingin.xhs',
  appUid: 'pm list packages -U com.xingin.xhs',
  proxyStart: "su -c /data/adb/xhs-proxy/start.sh",
  batteryRead: `su -c 'cat ${BATTERY}/capacity ${BATTERY}/temp ${BATTERY}/input_suspend ${BATTERY}/status'`,
  screenTimeout: 'settings get system screen_off_timeout',
  chargeStop: `su -c 'echo 1 > ${BATTERY}/input_suspend'`,
  chargeStart: `su -c 'echo 0 > ${BATTERY}/input_suspend'`,
  // This one and the brightness as root: Android 11 and 12 refused the shell user the brightness (WRITE_SETTINGS), and
  // may refuse it the Wi-Fi (CHANGE_WIFI_STATE).
  wifiEnable: "su -c 'svc wifi enable'",
  wifiRead: 'dumpsys wifi',
  airplaneRead: 'settings get global airplane_mode_on',
  dimBrightness: "su -c 'settings put system screen_brightness 10'",
  brightnessRead: 'settings get system screen_brightness',
  xhsProcessRead: 'ps -A -o pcpu,pid,args',
  topWindowRead: 'dumpsys window',
  pressHome: 'input keyevent KEYCODE_HOME',
  pressHomeRoot: "su -c 'input keyevent KEYCODE_HOME'",
  pressBack: 'input keyevent 4',
  pressBackRoot: "su -c 'input keyevent 4'",
});
const SHELL_ALLOWED = new Set(Object.values(SHELL));
// The exit is read as the XHS app's own user, so the check uses the route the app uses.
const exitCommand = (uid) => `su ${uid} -c 'curl -s -m 12 -w "\\n%{time_total}" https://ipinfo.io/json'`;
const EXIT = /^su (1\d{4}) -c /;

function assertAdb(serial, args) {
  if (typeof serial !== 'string' || !SERIAL.test(serial)) refuse('RED_LINE_ADB_SERIAL');
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) refuse('RED_LINE_ADB_ARGS');
  const [verb, ...rest] = args;
  const line = rest.join(' ');
  const ok = verb === 'shell' ? rest.length === 1 && (SHELL_ALLOWED.has(line) || (EXIT.test(line) && line === exitCommand(EXIT.exec(line)[1])))
    : verb === 'forward' ? line === '--list' || /^--remove tcp:\d{1,5}$/.test(line)
      : ['reconnect', 'get-state'].includes(verb) && !rest.length;
  if (!ok) refuse('RED_LINE_ADB_COMMAND', args.join(' ').slice(0, 80));
  return ['-s', serial, ...args];
}

const only = (body, keys) => !!body && typeof body === 'object' && Object.keys(body).every((k) => keys.includes(k));
const ROUTES = [
  [/^\/v1\/devices\/repair-connection$/, (b) => only(b, ['device_id'])],
  [/^\/v1\/device-leases$/, (b) => only(b, ['device_id', 'owner'])],
  [/^\/v1\/device-leases\/(?:heartbeat|release)$/, (b) => only(b, ['lease'])],
  [/^\/v1\/desktop\/close$/, (b) => only(b, ['lease'])],
  // Bounded 1-read canary probe after Class C rest elapses (refuses while brake is active).
  [/^\/v1\/devices\/[^/]+\/canary-probe$/, (b) => only(b, ['platform', 'target'])],
  // Returns a session to work. Can only clear faults via verified canary probe (canary_verified:true, by:'brain-canary'); never blindly.
  [/^\/v1\/devices\/[^/]+\/recover$/, (b) =>
    (only(b, ['clear_faults', 'unquarantine', 'by', 'reason']) && b.clear_faults === false && b.unquarantine === false)
    || (only(b, ['platform', 'clear_faults', 'unquarantine', 'canary_verified', 'by', 'reason']) && b.canary_verified === true && b.by === 'brain-canary')],
];
function assertServiceCall(route, body) {
  if (!ROUTES.some(([path, allowed]) => path.test(route) && allowed(body))) refuse('RED_LINE_SERVICE_CALL', String(route).slice(0, 80));
}

const LIMIT_KEY = /brake|pac(?:e|ing)|(?:^|_)caps?(?:$|_)|(?:^|_)rate|limit|(?:^|_)gap|speed|burst|probation|sleep|quota|approv/i;
// A directive says who covers for whom, or that a collector should wait. It carries no limit.
function assertDirective(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, inner] of Object.entries(value)) {
    if (!Array.isArray(value) && LIMIT_KEY.test(key)) refuse('RED_LINE_DIRECTIVE', key);
    assertDirective(inner);
  }
}

const safeLabel = (label) => typeof label === 'string' && isSafeDismissLabel(label);
const TAP_REFUSED = { screen_unreadable: 'RED_LINE_SCREEN_UNREADABLE', auth_or_risk_node: 'RED_LINE_AUTH_SCREEN' };
// A tap needs a readable screen with no login or risk text on it, and a known close label or a point.
function assertTap(nodes, target) {
  const barred = tapBlock(nodes);
  if (barred) refuse(TAP_REFUSED[barred]);
  if (!(Array.isArray(target) ? parseDismissBox(target) : safeLabel(target))) refuse('RED_LINE_TAP_TARGET');
}

// Hard-lock against tapping install/upgrade/allow/auth buttons inside modal dismissal.
const INSTALL_OR_UNSAFE_RE = /install|download|update now|upgrade now|free upgrade|立即升级|立即更新|马上更新|安装|下载|允许|开启|同意|登录|验证|切换账号/i;
const FORBIDDEN_VISION_RE = /captcha|login|verif|restrict|own_account/i;

function assertSafeModalDismiss(nodes, target, vision = null) {
  if (vision && FORBIDDEN_VISION_RE.test(`${vision.screen_class || ''} ${vision.subject || ''} ${vision.class || ''}`)) {
    refuse('RED_LINE_AUTH_SCREEN');
  }
  if (typeof target === 'string' && INSTALL_OR_UNSAFE_RE.test(target)) {
    refuse('RED_LINE_INSTALL_OR_UNSAFE_TAP', target.slice(0, 40));
  }
  assertTap(nodes, target);
}

module.exports = {
  SHELL, exitCommand, SERIAL, assertAdb, assertServiceCall, assertDirective, assertTap,
  assertSafeModalDismiss, INSTALL_OR_UNSAFE_RE, safeLabel, TAP_REFUSED, refuse,
};
