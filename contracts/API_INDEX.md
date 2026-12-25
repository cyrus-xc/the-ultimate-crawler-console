# Local API index

| API | Contract | Implementation |
| --- | --- | --- |
| Queued collection requests, results, decisions | [Request v1](README.md) | [contract](../service/contract.js), [worker](../service/worker.js), [HTTP](../service/server.js) |
| XHS two-round count/date card discovery (optional pin exclusion), selected details/comments | [Discovery sessions v1](discovery-sessions-v1.md) | [implementation record](../docs/DISCOVERY_SESSIONS.md), [service](../service/discovery_sessions.js) |
| Requests by target, newest first (`GET /v1/requests?platform=&operation=&target=`), original responses (`GET /v1/raw-evidence/:observation_id`) | [Request v1](README.md#durable-original-response-references) | [HTTP](../service/server.js) |
| Account activities: propose, decide, list (`/v1/activities`), conversations (`/v1/dm/*`), an account's day and what it may do (`GET /v1/devices/:id/plan`) | what to propose and what a reply means is decided in the pipeline (xhs-analysis `app/server/outreach`) | [activity](../service/web_activity.js), [HTTP](../service/server.js) |
| What happens in the service, for watchers (`GET /v1/events?cursor=&limit=&types=`, JSON or `text/event-stream`) | device, activity and discovery events, failed units and finished requests, oldest first; go on with `next_cursor` or `Last-Event-ID` | [events](../service/store.js), [HTTP](../service/server.js) |
| Codes that say a device or its account is out, for whoever has to decide if a failure is the device pool's or its own | [device-outage-codes.v1.json](device-outage-codes.v1.json), copied byte for byte | [module](../service/outage_codes.js), `node service/outage_codes.js` prints it |
| External device control leases | [Service overview](../README.md#local-api) | [lease fencing](../service/store_leases.js), [gateway](../service/device_gateway.js), [HTTP](../service/server.js) |

All APIs require existing local service authentication. Contracts describe source
behavior, not proof that a particular device operation has passed real acceptance.
