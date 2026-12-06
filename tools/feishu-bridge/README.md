# Feishu bridge

Cards for pending `dm` / `post` activities and follow batches; Approve/Reject
buttons and `@bot ok D12` / `@bot reject D12` over the Feishu long connection;
"Approve all DMs" on DM cards, "Approve all (N)" on follow plans and `@bot ok all`
(`ok all D` / `ok all F`) approve every waiting card already shown, after a confirm
(posts never in bulk, DMs asking for contact details skipped);
KOL replies as thread cards, answered by replying to the card with `@bot text`.

- Run: `node tools/feishu-bridge/main.js` (unit: `deploy/systemd/crawler-feishu-bridge.service`)
- Smoke without Feishu: `FEISHU_BRIDGE_DRY_RUN=1 node tools/feishu-bridge/main.js --once`
- Test group: `FEISHU_BRIDGE_CHAT_ID=oc_...`
- Env (xhs-analysis/.env): `FEISHU_APP_ID`, `FEISHU_APP_SECRET`, `FEISHU_CHAT_ID`, `FEISHU_APPROVER_OPEN_ID` (comma list)
- State: `runtime/feishu-bridge/state.json` (cards already sent; delete = re-send everything)
- Service: `GET /v1/activities`, `POST /v1/activities/decide` (falls back to `/:id/approve|reject`),
  `GET /v1/dm/threads?since=`, `POST /v1/dm/reply`
- Feishu console: long connection for events and callbacks, event `im.message.receive_v1`,
  callback `card.action.trigger`, scopes `im:message:send_as_bot`, `im:message.group_at_msg:readonly`,
  `im:resource` (photo upload); if card updates fail with a permission error (code 99991672), add `im:message`.
- Find the approver's open_id: run the bridge, @bot in the group, read `message from non-approver open_id ...` in the journal.
