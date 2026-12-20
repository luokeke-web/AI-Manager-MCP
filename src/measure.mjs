// Optional, numeric-only measurements of direct Node test-file workers.
// Never use diagnostics or worker telemetry to decide whether a test passed.
import { writeSync } from 'node:fs';
import summary from './test-summary.mjs';
const marker=process.env.AIM_TEST_METRICS;
if (marker && process.env.NODE_TEST_CONTEXT) {
  delete process.env.AIM_TEST_METRICS;
  process.once('exit',()=>{
    try {
      const {userCPUTime,systemCPUTime,maxRSS}=process.resourceUsage();
      writeSync(2,'\n'+marker+' '+process.pid+' '+(userCPUTime+systemCPUTime)+' '+maxRSS+'\n');
    } catch { /* Unavailable telemetry is not an estimated zero. */ }
  });
}
export default async function* measured(events) {
  const workers=new Set();
  let cpu=0,peak=0,invalid=false;
  async function* tap(){
    for await(const event of events){
      if(marker && event.type==='test:stderr'){
        for(const line of String(event.data.message).split(/\r?\n/)){
          if(!line.startsWith(marker+' '))continue;
          const values=line.slice(marker.length+1).split(' ').map(Number);
          const [pid,us,kib]=values;
          if(values.length!==3 || !values.every(n=>Number.isSafeInteger(n)&&n>=0) || !pid || !kib || workers.has(pid))invalid=true;
          else {workers.add(pid);cpu+=us;peak=Math.max(peak,kib);}
        }
      }
      yield event;
    }
  }
  for await(const text of summary(tap())){
    const complete=!invalid && workers.size>0 && workers.size===process.argv.length-1 && Number.isSafeInteger(cpu) && Number.isSafeInteger(peak*1024);
    yield JSON.stringify({...JSON.parse(text),workers:{samples:workers.size,complete,
      cpuUs:complete?cpu:null,maxSingleRssBytes:complete?peak*1024:null}});
  }
}
