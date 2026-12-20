#!/usr/bin/env node
// Keep the launcher runnable from any directory without loading the app first.
import {homedir} from 'node:os';
import {join,isAbsolute,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
const [major,minor]=process.versions.node.split('.').map(Number);
const [cmd='config',...args]=process.argv.slice(2);
const home=process.env.AIM_HOME||join(homedir(),'.ai-manager');
try{
  if(major<24||major===24&&minor<2)throw Error('请使用 Node.js 24.2 或以上版本');
  if(!isAbsolute(home))throw Error('请将 AIM_HOME 设为绝对路径');
  if(['install','status','uninstall'].includes(cmd)){
    const {configure}=await import('./src/global.ts');
    console.log(JSON.stringify(configure(cmd)));
  }else{
    process.env.AIM_PROFILE='portable';process.env.AIM_HOME=home;
    switch(cmd){
      case 'config':{
        const entry={command:process.execPath,args:[import.meta.filename,'stdio'],env:{AIM_HOME:home}};
        console.log(JSON.stringify({mcpServers:{ai_manager:entry}},null,2));break;
      }
      case 'stdio':{const {serveMcp}=await import('./src/mcp.ts');await serveMcp();break;}
      case 'check':{
        const rpc=(id,method,params={})=>JSON.stringify({jsonrpc:'2.0',id,method,params});
        const input=[rpc(1,'initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'check',version:'1'}}),rpc(undefined,'notifications/initialized'),rpc(2,'tools/list'),rpc(3,'tools/call',{name:'manager_team',arguments:{op:'doctor'}})].join('\n')+'\n';
        const child=spawnSync(process.execPath,[import.meta.filename,'stdio'],{encoding:'utf8',input,timeout:12000,windowsHide:true});
        if(child.status!==0)throw Error('MCP 启动失败，请检查运行环境和数据目录');
        const rows=child.stdout.trim().split('\n').map(line=>JSON.parse(line));
        const get=id=>rows.find(r=>r.id===id)?.result;
        const tools=get(2).tools.map(t=>t.name),report=JSON.parse(get(3).content[0].text);
        if(!report.ready||report.connectedMcp!==get(1).serverInfo.version||tools.join()!=='manager_team')throw Error('MCP 自检失败，请检查安装版本与数据目录权限');
        console.log(JSON.stringify({ready:true,version:report.connectedMcp,profile:report.integration,tools,home}));break;
      }
      case 'backup':case 'restore':{
        if(args.length!==1)throw Error('请指定离线备份文件路径');
        const {migrate}=await import('./src/migrate.ts');console.log(JSON.stringify(migrate(cmd,home,resolve(args[0]))));break;
      }
      default:throw Error('用法 node aim.mjs config|check|stdio|install|status|uninstall|backup <文件>|restore <文件>');
    }
  }
}catch(e){console.error(e.message);process.exitCode=1;}
