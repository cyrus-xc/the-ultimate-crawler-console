"use strict";
const {LocalWorker}=require('./worker');
// SQLite owns ordering/leases. This loop is only a wakeup mechanism; restart does
// not reset dispatch order or assume expired input processes have stopped.
// What happens in this process wakes it at once (store.onChange). What only time brings (a pause that ends, a lease that
// runs out), what another process wrote, and a call that was lost, it finds by the clock, a second later at most.
class Scheduler {
  constructor(store,adapters,{pollMs=1000,quietMs=100,onError=()=>{},...workerOptions}={}) {
    if(!Number.isInteger(pollMs)||pollMs<1)throw new TypeError('Invalid scheduler interval');
    this.store=store;this.worker=new LocalWorker(store,adapters,workerOptions);
    // Well inside the third of a lease that the store takes for a stall of the whole process (thaw).
    this.pollMs=Math.min(pollMs,Math.max(1,Math.floor(store.leaseMs/6)));this.quietMs=quietMs;
    this.onError=onError;this.timer=null;this.closing=false;this.woken=false;this.lookedAt=-Infinity;
  }
  tick(){if(this.closing)return 0;this.store.expire();this.store.awake=Date.now();return this.worker.dispatch();}
  start(){
    if(this.closing)throw new Error('SCHEDULER_CLOSED');
    if(this.timer)return this;
    this.unsubscribe=this.store.onChange(()=>this.wake());
    this.look();return this;
  }
  look(){
    this.woken=false;this.lookedAt=performance.now();
    this.timer=setTimeout(()=>this.look(),this.pollMs);
    try{this.tick();}catch(error){this.lastError=error.code||'SCHEDULER_FAILED';this.onError(error);}
  }
  // At once after a quiet moment, otherwise quietMs after the last look: a look writes events itself, and must not chase them.
  wake(){
    if(this.woken||this.closing)return;
    this.woken=true;clearTimeout(this.timer);
    this.timer=setTimeout(()=>this.look(),Math.max(0,this.lookedAt+this.quietMs-performance.now()));
  }
  async close(){this.closing=true;this.unsubscribe?.();clearTimeout(this.timer);this.timer=null;this.store.awake=undefined;await this.worker.close();}
}
module.exports={Scheduler};
