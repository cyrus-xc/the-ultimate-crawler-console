'use strict';
// Entry point: node tools/feishu-bridge/main.js [--once]
//   FEISHU_BRIDGE_DRY_RUN=1  print cards instead of sending (own state file, no long connection)
//   FEISHU_BRIDGE_CHAT_ID    send to this chat instead of FEISHU_CHAT_ID (a test group)
//   --once                   one poll, then exit (smoke test)
const path=require('node:path');
const {fromEnv}=require('./bridge');

async function main(argv=process.argv.slice(2)){
 const runtime=path.resolve(process.env.CRAWLER_RUNTIME_DIR||'runtime');
 const analysisRoot=path.resolve(process.env.XHS_ANALYSIS_ROOT||path.join(process.env.HOME||'.','Development','xhs-analysis'));
 const {bridge,dry}=fromEnv({analysisRoot,runtime});
 if(argv.includes('--once')){console.log(JSON.stringify(await bridge.sync()));return;}
 if(!dry)await bridge.connect(require('@larksuiteoapi/node-sdk'));
 const controller=new AbortController();
 for(const s of ['SIGTERM','SIGINT'])process.on(s,()=>{controller.abort();bridge.ws?.close?.();process.exit(0);});
 await bridge.run({signal:controller.signal});
}
if(require.main===module)main().catch(e=>{process.stderr.write('[feishu-bridge] '+(e.code||'')+' '+e.message+'\n');process.exit(1);});
module.exports={main};
