'use strict';
// Look, then decide: the two turns of the brain, and what a look may never do.
const test = require('node:test');
const assert = require('node:assert/strict');
const { PLAYBOOKS } = require('../tools/brain/playbooks');
const { SAID, REPORT, parseDecision } = require('../tools/brain/qwen_brain');
const { MIN, HOUR, OPPO, REDMI, says, calls, http, fleet } = require('./fixtures/brain_fleet');

const LOOK = 'vision__inspect_screen';
const gone = (f, id = OPPO) => f.store.event(null, 'unit.failed', { unit_id: 'none', device_id: id, code: 'OBSERVER_DETACHED' });
const node = (text, i) => ({ text, package: 'com.xingin.xhs', class: 'android.widget.TextView', clickable: 'true', enabled: 'true', center: [540, 900 + i * 150], width: 400, height: 90 });
const names = (ask) => (ask.body.tools || []).map((x) => x.function.name);
const last = (f) => f.lines('brain', 'decisions.jsonl').at(-1);
// The model's answers, one after the other, and what the eye sees when it is asked.
function script(f, seen, ...answers) {
  const eye = [];
  f.w.healer.ctx.inspect = async ({ device_id }) => { eye.push(device_id); return { status: 'ok', visible_error: '', confidence: 0.9, ...seen }; };
  f.model = async (body) => (answers.shift() || http(503))(body);
  return eye;
}
const looks = (more = {}) => calls('vision.inspect_screen', { device_id: more.id || OPPO }, { diagnosis: 'Something may cover the App.', root_cause_class: 'unknown', ...more.said });
const reports = (said) => calls(REPORT, {}, said);

test('what the model says beside its tool is part of every schema, and survives a native call whose text is empty', async (t) => {
  const f = await fleet(t);
  f.phones.c7dee0b3.observers = [77];
  f.model = calls('phone.frida_recycle', { serial: 'c7dee0b3' }, { escalate: true, escalation_summary: 'Check the cable of the phone.' });
  gone(f); await f.look();
  assert.ok(names(f.asks[0]).includes(REPORT) && names(f.asks[0]).includes(LOOK));
  for (const { function: x } of f.asks[0].body.tools) {
    assert.deepEqual(x.parameters.required.slice(0, 3), ['diagnosis', 'root_cause_class', 'escalate'], x.name);
    assert.ok(x.parameters.properties.root_cause_class.enum.includes('usb') && x.parameters.additionalProperties === false, x.name);
  }
  for (const [tool, spec] of Object.entries(PLAYBOOKS)) assert.deepEqual(Object.keys(spec.params).filter((k) => Object.hasOwn(SAID, k)), [], `${tool} has no argument of that name`);
  const { status, decision } = last(f);
  assert.deepEqual([status, decision.diagnosis, decision.root_cause_class, decision.confidence, decision.escalate, decision.escalation_summary, decision.action],
    ['acted', 'Our observer stayed behind on the phone.', 'app_or_observer', 0.8, true, 'Check the cable of the phone.', { tool: 'phone.frida_recycle', args: { serial: 'c7dee0b3' } }]);
  assert.equal(f.episodes('phone.frida_recycle')[0].hypothesis, 'Our observer stayed behind on the phone.');
  assert.match(f.sent[0], /person needed.*OPPO[\s\S]*Our observer stayed behind[\s\S]*Please: Check the cable/);
  // Other servers say it in the text of the message, and some send a truth value as a word.
  const native = (args, content = '') => parseDecision({ content, tool_calls: [{ function: { name: 'phone__frida_recycle', arguments: args } }] });
  assert.deepEqual([native('{"serial":"x"}', '{"diagnosis":"from the text","escalate":false}').diagnosis, native({ serial: 'x', escalate: 'true' }).escalate, native('{"serial":"x"}').diagnosis, native('{broken')], ['from the text', true, null, null]);
  assert.deepEqual([parseDecision({ content: '', tool_calls: [{ function: { name: REPORT, arguments: '{"diagnosis":"d","confidence":null}' } }] }).action, native('{"confidence":null}').confidence], [null, null]);
});

test('a look is no answer: what was on the screen goes back, and the second answer acts on it', async (t) => {
  const f = await fleet(t);
  const eye = script(f, { screen_class: 'popup', subject: 'harmless_popup', visible_error: 'Free upgrade at https://example.com/x' }, looks(),
    calls('device.dismiss_harmless_popup', { device_id: OPPO, label_or_box: 'Later' }, { diagnosis: 'An upgrade offer covers the App.', root_cause_class: 'ui_popup' }));
  f.nodes = ['Free upgrade', 'Install now', 'Later'].map(node);
  gone(f); await f.look();
  assert.deepEqual([f.asks.length, eye, f.taps], [2, [OPPO], ['Later']]);
  assert.equal(f.w.state.llm.length, 2, 'both turns count for the hourly cap');
  const [one, two] = f.asks;
  assert.deepEqual(two.body.messages.slice(0, 2), one.body.messages, 'it goes on from the first question');
  const [call, told] = two.body.messages.slice(2);
  assert.deepEqual([call.role, call.tool_calls[0].function.name, told.role, told.tool_call_id === call.tool_calls[0].id], ['assistant', LOOK, 'tool', true]);
  assert.deepEqual(JSON.parse(told.content).on_screen, { screen_class: 'popup', subject: 'harmless_popup', visible_error: 'Free upgrade at …', confidence: 0.9 });
  assert.deepEqual([names(one).includes(LOOK), names(two).includes(LOOK), names(two).includes(REPORT)], [true, false, true], 'one look for each case');
  const said = last(f);
  assert.deepEqual([said.status, said.looked.screen_class, said.decision.diagnosis, said.result.tapped_label], ['acted', 'popup', 'An upgrade offer covers the App.', 'Later']);
  // The look itself is no case that healed, and the memory of the action knows the screen.
  assert.deepEqual(f.episodes('vision.inspect_screen').map((e) => [e.decided_by, e.verify_status, e.verify_due_ms]), [['qwen4', 'pending', null]]);
  assert.deepEqual(f.episodes('device.dismiss_harmless_popup').map((e) => [e.vision_class, e.vision_subject]), [['popup', 'harmless_popup']]);
  for (const ms of [3 * MIN, 13 * MIN]) { f.pass(ms); await f.w.verifyPlaybooks(f.now()); }
  const { healed_count, healed_real } = f.w.healScorecard(f.now());
  assert.deepEqual([healed_count, healed_real, f.episodes('vision.inspect_screen')[0].verify_status], [1, 1, 'pending']);
});

test('after the look the model may report, and a person hears of it once', async (t) => {
  const f = await fleet(t);
  script(f, { screen_class: 'access_restricted', subject: 'own_account' }, looks(), reports({ diagnosis: 'XHS restricts our account.', root_cause_class: 'platform_signal', escalate: true, escalation_summary: 'Check the account on the phone.' }));
  gone(f); await f.look();
  const said = last(f);
  assert.deepEqual([said.status, said.looked.subject, said.decision.action, said.escalated, f.asks.length], ['no_action', 'own_account', null, true, 2]);
  assert.match(f.sent[0], /XHS restricts our account[\s\S]*Check the account on the phone/);
  assert.deepEqual([f.commands, f.taps, f.sent.length], [[], [], 1]);
});

test('red line: on what the look showed as a login or a check, the second answer taps nothing', async (t) => {
  const f = await fleet(t);
  script(f, { screen_class: 'security_verification', subject: 'captcha_wall' }, looks(), calls('device.dismiss_harmless_popup', { device_id: OPPO, label_or_box: 'Later' }));
  f.nodes = ['Later'].map(node);   // the node list alone would have let it through
  gone(f); await f.look();
  assert.deepEqual([last(f).status, last(f).reason, f.taps, f.episodes('device.dismiss_harmless_popup').length], ['refused', 'RED_LINE_AUTH_SCREEN', [], 0]);
  assert.match(f.sent[0], /RED_LINE_AUTH_SCREEN/);
});

test('there is no third turn, and no second look', async (t) => {
  const f = await fleet(t);
  const eye = script(f, { screen_class: 'home_feed', subject: 'normal_page' }, looks(), looks(), looks());
  gone(f); await f.look();
  assert.deepEqual([f.asks.length, eye.length, last(f).status, last(f).reason], [2, 1, 'refused', 'PLAYBOOK_NOT_OFFERED']);
});

const LOOSE = { battery: { level_pct: 45, status: 'discharging', powered: false, vbus_mv: 4000, input_settled_ma: 50 } };
// A state that stays: a phone on a bad charger, in a brake. It is asked about once in three hours.
async function standing(t, display) {
  const f = await fleet(t);
  f.telemetry(OPPO); f.telemetry(REDMI, { ...LOOSE, display });
  f.brake(REDMI, f.now() + 20 * HOUR);
  f.drop(REDMI);
  return f;
}

test('without a second answer the case stays open: it is asked again, and a person the first one wanted is told', async (t) => {
  const f = await standing(t, { wakefulness: 'Awake' });
  const eye = script(f, { screen_class: 'home_feed', subject: 'normal_page' }, looks({ id: REDMI, said: { escalate: true, escalation_summary: 'Change the charger.' } }), looks({ id: REDMI }), reports({ diagnosis: 'Its charger gives nothing.', root_cause_class: 'power' }));
  f.w.state.llm = Array(39).fill(f.now());   // one call is left in this hour
  await f.look();
  assert.deepEqual([last(f).device_id, last(f).status, last(f).reason, last(f).looked.screen_class, last(f).escalated], [REDMI, 'looked', 'MODEL_BUDGET', 'home_feed', true]);
  assert.deepEqual([f.asks.length, eye.length], [1, 1], 'the second turn takes a call of the same forty');
  assert.match(f.sent[0], /Change the charger/);
  f.telemetry(OPPO); f.telemetry(REDMI, { ...LOOSE, display: { wakefulness: 'Awake' } });
  await f.look(61 * MIN);
  assert.deepEqual([last(f).status, last(f).decision.root_cause_class, f.asks.length], ['no_action', 'power', 3], 'decided now');
  await f.look(HOUR);
  assert.equal(f.asks.length, 3, 'and quiet for three hours');
});

test('a dark screen is not looked at: the tool is not offered, and whoever asks for it hears why', async (t) => {
  const f = await standing(t, { wakefulness: 'Asleep' });
  const eye = script(f, { screen_class: 'app_crash_or_blank' }, looks({ id: REDMI }), reports({ diagnosis: 'It rests on a bad charger.', root_cause_class: 'power' }));
  await f.look();
  assert.ok(!names(f.asks[0]).includes(LOOK));
  assert.deepEqual([JSON.parse(f.asks[1].body.messages.at(-1).content).no_look, last(f).looked, last(f).status], ['PHONE_ASLEEP', { refused: 'PHONE_ASLEEP' }, 'no_action']);
  assert.equal((await f.run('vision.inspect_screen', { device_id: REDMI })).code, 'PHONE_ASLEEP');
  for (const [wakefulness, code] of [['Dozing', 'PHONE_ASLEEP'], ['Awake', undefined], [null, undefined]]) {
    f.telemetry(REDMI, { ...LOOSE, display: { wakefulness } });
    assert.equal((await f.run('vision.inspect_screen', { device_id: REDMI })).code, code, String(wakefulness));
  }
  assert.deepEqual([eye.length, f.episodes('vision.inspect_screen').length], [2, 2], 'a refused look is no episode');
});

test('a server without tool calling is asked both times for the JSON object, and shadow mode does not look', async (t) => {
  const f = await fleet(t);
  const plain = [{ diagnosis: 'Unclear.', action: { tool: 'vision.inspect_screen', args: { device_id: OPPO } }, escalate: false }, { diagnosis: 'An ordinary page.', root_cause_class: 'app_or_observer', action: null, escalate: false }];
  const eye = script(f, { screen_class: 'home_feed', subject: 'normal_page' });
  f.model = async (body) => (body.tools ? http(400) : says(plain.shift()))(body);
  gone(f); await f.look();
  assert.deepEqual(f.asks.map((a) => !!a.body.tools), [true, false, false], 'tools are not tried a second time');
  const [said, told] = f.asks[2].body.messages.slice(2);
  assert.deepEqual([said.role, told.role, JSON.parse(told.content).on_screen.screen_class, last(f).status, last(f).decision.diagnosis], ['assistant', 'user', 'home_feed', 'no_action', 'An ordinary page.']);
  assert.equal(eye.length, 1);

  const shadow = await fleet(t, { env: { BRAIN_SHADOW_MODE: '1' } });
  const closed = script(shadow, {}, looks(), looks());
  gone(shadow); await shadow.look();
  assert.deepEqual([shadow.asks.length, closed, shadow.lines('brain', 'shadow-decisions.jsonl')[0].status], [1, [], 'proposed']);
});
