"""AI-Manager architecture drawings. Python 3 + PyMuPDF. Run: python render.py
All geometry is shared by the text-based SVG, vector PDF and monochrome previews.
"""
from pathlib import Path
from xml.sax.saxutils import escape
import math
import fitz

ROOT=Path(__file__).resolve().parent
W,H=2100,1440
font=fitz.Font('china-s')
pdf=fitz.open(); toc=[]; files=[]
black=(0,); white=(1,)

def text(x,y,s,size=22,cap=0,bold=False,align='left'):
    s=str(s)
    if not s:return
    for c in s:
        assert font.has_glyph(ord(c)),(c,s)
    if cap:size=min(size,cap/font.text_length(s,fontsize=1))
    assert size>=16,(size,s)
    width=font.text_length(s,fontsize=size)
    x-=width*{'left':0,'center':.5,'right':1}[align]; y+=.355*size
    assert x>=0 and x+width<=W and size<=y<H,(x,y,s)
    p.insert_text((x,y),s,fontname='Atlas',fontsize=size,color=black,fill=black,render_mode=2 if bold else 0,border_width=.035 if bold else 0)
    svg.append(f'<text x="{x:.2f}" y="{y:.2f}" font-size="{size:.2f}" font-weight="{700 if bold else 400}" textLength="{width:.2f}" lengthAdjust="spacingAndGlyphs">{escape(s)}</text>')

def mid(x,y,s,n=20,cap=0,b=False):text(x,y,s,n,cap,b,'center')
def box(x,y,w,h,lw=1.8,dash=False):
    p.draw_rect((x,y,x+w,y+h),color=black,width=lw,dashes='[10 7] 0' if dash else None)
    attr='stroke-dasharray="10 7"' if dash else ''
    svg.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" stroke="black" fill="none" stroke-width="{lw}" {attr}/>')

def wire(*pts,dash=False,arr=True,lw=2):
    assert all((a==c) != (b==d) for (a,b),(c,d) in zip(pts,pts[1:])),pts
    p.draw_polyline(pts,color=black,width=lw,dashes='[10 7] 0' if dash else None)
    attr='stroke-dasharray="10 7"' if dash else ''
    points=' '.join(f'{x},{y}' for x,y in pts)
    svg.append(f'<polyline points="{points}" fill="none" stroke="black" stroke-width="{lw}" {attr}/>')
    if arr:
        (a,b),(x,y)=pts[-2:];L=math.hypot(x-a,y-b);dx=(x-a)/L;dy=(y-b)/L
        poly=[(x,y),(x-13*dx-6*dy,y-13*dy+6*dx),(x-13*dx+6*dy,y-13*dy-6*dx)]
        p.draw_polyline(poly,color=black,fill=black,closePath=True,width=1)
        svg.append('<polygon fill="black" points="'+' '.join(f'{u},{v}' for u,v in poly)+'"/>')

def line(x,y,X,Y,lw=1.2,dash=False):wire((x,y),(X,Y),arr=False,lw=lw,dash=dash)
def begin(name,title,caption):
    global p,svg
    files.append(name);toc.append([1,title,len(files)])
    p=pdf.new_page(width=W,height=H);p.insert_font(fontname='Atlas',fontbuffer=font.buffer)
    svg=[f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif" fill="black">',f'<title>{escape(title)}</title>',f'<rect width="{W}" height="{H}" fill="white"/>']
    text(44,49,title,36,1140,True);text(2056,51,caption,21,862,False,'right')
    line(44,87,2056,87,1.8)

def end():
    name=files[-1];(ROOT/(name+'.svg')).write_text('\n'.join(svg+['</svg>']),encoding='utf8')
    pix=p.get_pixmap(matrix=fitz.Matrix(1.6,1.6),colorspace=fitz.csGRAY,alpha=False);pix.save(ROOT/(name+'.png'))
    print(name,len(p.get_text().strip()),flush=True)

def node(x,y,w,h,t,*rows):
    box(x,y,w,h);text(x+15,y+26,t,24,w-30,True);line(x,y+51,x+w,y+51)
    for i,s in enumerate(rows):text(x+15,y+51+(i+.5)*(h-51)/len(rows),s,21,w-30)

def group(x,y,w,h,title):
    box(x,y,w,h,1.5,True);text(x+16,y+24,title,21,w-35,True)

def down(x,a,b,t='',off=15,dash=False):
    wire((x,a),(x,b),dash=dash)
    if t:text(x+off,(a+b)/2,t,19,0,False,'left' if off>0 else 'right')

def across(a,b,y,t='',dash=False,top=True):
    wire((a,y),(b,y),dash=dash)
    if t:mid((a+b)/2,y+(-21 if top else 21),t,19,abs(b-a)-5)

def matrix(x,y,widths,heights,rows,sz=20):
    assert len(heights)==len(rows);box(x,y,sum(widths),sum(heights))
    for i in range(1,len(widths)):line(x+sum(widths[:i]),y,x+sum(widths[:i]),y+sum(heights))
    for i,(r,h) in enumerate(zip(rows,heights)):
        assert len(r)==len(widths)
        if i:line(x,y,x+sum(widths),y,1.7 if i==1 else 1)
        for j,(s,w) in enumerate(zip(r,widths)):
            parts=s.split('\n')
            for k,v in enumerate(parts):text(x+sum(widths[:j])+12,y+h/2+(k-(len(parts)-1)/2)*27,v,sz,w-24,i==0)
        y+=h

X=[44,572,1100,1628];Y=[162,431,700,969,1238]
def grid(i,j,t,*r):node(X[i],Y[j],428,158,t,*r)
def link(i,j,t='',rev=False,dash=False):
    a=X[i]+428;b=X[i+1];across(b if rev else a,a if rev else b,Y[j]+79,t,dash)
def drop(i,j,t='',delta=0,off=16,dash=False):down(X[i]+214+delta,Y[j]+158,Y[j+1],t,off,dash)

def runtime():
    begin('01-runtime','系统部署与进程通信','AI-Manager 13.0.0　实线：调用与读写　虚线框：运行边界')
    for i,t in enumerate(['宿主应用','MCP 服务进程','命令行与后台管理','后台工作进程与子进程']):group(X[i]-15,105,458,1041,t)
    grid(0,0,'MCP 客户端','管理连接、工具清单与请求 ID','按行写入 JSON-RPC 2.0 请求','读取响应中的 content 和 isError')
    grid(1,0,'协议入口  mcp.ts','serveMcp 监听标准输入','handleLine 分派消息和工具调用','主线程处理握手、探活和工具列表')
    grid(2,0,'命令适配器  cli.ts','由主线程按命令启动 Node.js 子进程','解析命令参数和标准输入','向调用方返回单条 JSON 结果')
    grid(3,0,'后台入口  cli.ts serve','recovery.ts 注册工作进程','登记 PID、程序版本与运行时','按心跳检查是否仍持有执行权')
    for i,t in enumerate(['stdio','execFile','spawn']):link(i,0,t)
    grid(0,1,'组长与成员会话','分工、创建、复用和关闭 Agent','组长回传实际模型与推理档位','成员用各自的凭据领取和完成任务')
    grid(1,1,'工单线程  team-worker.ts','每个连接按需创建一个 Worker','接收请求和可选模型目录','调用 coordinate 并回传执行结果')
    grid(2,1,'任务登记  spec.ts / store.ts','解析 jobs 下的任务定义','解析项目路径、保存输入与检查项快照','写入 jobs 并记录初始事件')
    grid(3,1,'任务执行  engine.ts','领取任务快照和租约','组织模块、模型请求与候选检查','按任务版本保存进度和复核结论')
    drop(0,0,'宿主调度');drop(1,0,'postMessage');drop(2,0,'submit',-84);drop(3,0,'claim / execute',-68)
    grid(0,2,'原生执行环境','使用宿主提供的文件和工具权限','直接处理授权范围内的项目文件','检查结果由会话提交给工单协调器')
    grid(1,2,'工单协调器  team-board.ts','身份与租约、任务池、消息和验收','通过 swarm.ts 生成调度动作','通过 quality.ts 绑定当前成果版本')
    grid(2,2,'后台任务存储  Store','jobs：快照、租约和执行状态','events：领取、变更、检查和复核','daemon 系列表：进程、启动与恢复')
    grid(3,2,'模型适配  agent.ts','Codex CLI 或分角色 HTTP 服务','读取结构化输出和用量事件','开发输出交给引擎生成候选文件')
    drop(0,1,'调用工具');drop(1,1,'coordinate');drop(2,1,'写入任务');drop(3,1,'模型调用',-28)
    wire((1628,499),(1578,499),(1578,782),(1528,782));text(1514,643,'领取 / 保存',19,0,False,'right')
    grid(0,3,'项目文件系统','项目源码、测试、文档','原生执行按工作区权限读写','后台读取声明的文件作为快照')
    grid(1,3,'协作状态  room-state.ts','rooms 保存当前工单和任务池','room_drafts 单独保存历史正文','participants 与 mailbox 保存成员消息')
    grid(2,3,'数据库连接  node:sqlite','同一数据目录内共享数据库文件','以事务协调不同进程和线程的写入','按任务租约校验后台状态提交')
    grid(3,3,'检查进程  node --permission','verify.ts 以候选目录为工作目录','脚本通过标准输入执行','向引擎返回退出码及观测结果')
    drop(0,2,'读写');drop(1,2,'工单事务');drop(2,2,'任务事务');link(1,3,'SQL')
    wire((2056,510),(2091,510),(2091,1048),(2056,1048))
    grid(0,4,'便携入口  aim.mjs stdio','客户端启动 aim.mjs 加载 mcp.ts','仅公开 manager_team','默认目录：~/.ai-manager')
    grid(1,4,'受管入口  global.ts','注册 src/mcp.ts 与集成文件','AIM_MANAGED=1，提供七个工具','默认目录：安装目录下的 data/')
    grid(2,4,'持久化文件  manager.sqlite','AIM_HOME 可指定数据根目录','WAL 日志与共享内存协调访问','离线迁移由 migrate.ts 负责')
    grid(3,4,'后台文件目录','runs/：任务副本和检查输入','exports/：原始与候选文件的差异','worker.log：后台进程日志')
    drop(2,3,'SQLite I/O');drop(3,3,'读取候选目录',-62)
    end()

def mcp():
    begin('02-mcp','MCP 协议与请求执行通道','主线程解析 JSON-RPC 2.0；协作线程、模型目录和命令子进程各自处理请求')
    node(44,124,470,156,'标准输入  serveMcp','按换行符分隔 JSON 消息','提取 jsonrpc、method、id、params','响应用同一 id 返回')
    node(682,124,665,156,'消息分派  handleLine','检查请求对象、协议版本和参数结构','initialize 协商版本；ping 返回空对象','tools/list 根据运行模式提供工具定义')
    node(1514,124,542,156,'协议响应与错误','缺少 id 的通知：无响应','解析失败 -32700；无效请求 -32600','方法未知 -32601；参数错误 -32602')
    across(514,682,202,'JSON 行');across(1347,1514,202,'协议响应')
    node(682,365,665,133,'工具调用  cliArgs / execute','按工具名称检查字段、任务文件名和 ID','分派到工单、模型或快照通道')
    down(1014,280,365,'tools/call')
    for x,w,t in [(44,591,'协作请求  manager_team'),(754,591,'模型接口  manager_models / manager_route'),(1464,592,'后台接口  manager_{submit, list, status, cancel}')]:group(x,579,w,640,t)
    for x in [340,1760]:wire((1014,540),(x,540),(x,579))
    down(1014,498,579)
    def band(i,j,t,*r):node([63,773,1483][i],[639,848,1057][j],553,140,t,*r)
    band(0,0,'请求排序  serial(runTeam)','同一连接按收到请求的顺序串行处理','Codex 受管调度核对运行时目录')
    band(0,1,'线程适配  teamClient','首次请求创建 Worker，后续请求复用','postMessage 发送 action，监听单次结果')
    band(0,2,'事务执行  team-worker.ts','持有 Store，调用 coordinate(store, action)','线程异常或 15 秒超时：返回结果未知')
    band(1,0,'目录读取  catalogReader','同时到达的查询共享一次读取','显式列出模型时刷新，其余请求可用缓存')
    band(1,1,'目录子进程  cli.ts models','角色绑定或 Codex 运行时发现','读取模型列表、可用性和支持的推理档位')
    band(1,2,'目录返回与路由  routing.ts','非空且无警告的目录缓存 30 秒','routePreview 按任务特征返回选模建议')
    band(2,0,'命令排序  serial(callCli)','校验命令和参数，按序启动独立 CLI','后台命令和工单请求使用不同的队列')
    band(2,1,'子进程调用  execFile','shell=false，超时 15 秒','stdout 最大缓冲区 32 MiB')
    band(2,2,'结果转换  callCli','解析单条 JSON；状态查询提取进度摘要','进程异常或响应无效时返回工具错误')
    for i,(s,t) in enumerate([('线程请求','消息与结果'),('缓存未命中','模型目录'),('命令与参数','标准输出')]):
        x=[340,1049,1760][i];down(x,779,848,s);down(x,988,1057,t)
    across(616,773,709,'派单查询',True)
    matrix(44,1252,[331,724,957],[56,72],[['返回类型','数据字段','处理方式'],['工具执行结果','result.content[]、result.isError','成功与工具错误均由 JSON-RPC 响应承载；协议错误单独返回 error 对象。']])
    end()



def swim(title,name,sub,lanes,events,footer):
    begin(name,title,sub)
    n=len(lanes);step=2012/n;xs=[44+(i+.5)*step for i in range(n)]
    for i,(h,m) in enumerate(lanes):
        a=xs[i];box(a-step/2+6,117,step-12,93)
        mid(a,145,h,24,step-30,True);mid(a,183,m,19,step-30);line(a,210,a,1193,1.4,True)
    for j,(i,k,s,resp) in enumerate(events):
        y=273+888*j/(len(events)-1);a=xs[i];b=xs[k]
        if i==k:
            wire((a,y-21),(a+64,y-21),(a+64,y+7),(a,y+7));text(a+78,y-9,s,20,step-100)
        else:
            across(a,b,y,'',resp)
            w=min(abs(b-a)-24,font.text_length(s,fontsize=20)+22)
            p.draw_rect(((a+b-w)/2,y-41,(a+b+w)/2,y-5),width=0,fill=white,color=None)
            svg.append(f'<rect x="{(a+b-w)/2}" y="{y-41}" width="{w}" height="36" fill="white"/>')
            mid((a+b)/2,y-23,s,20,abs(b-a)-30)
    matrix(44,1201,[405,785,822],[52,67,69],footer,20);end()

def swarm():
    swim('多 Agent 调度与宿主回执','03-agents','实线：发起调用　虚线：返回结果　同一 actionId 对应一次宿主动作',
        [('组长会话','MCP Client'),('工单协调器','team-board.ts'),('调度器','swarm.ts / strategy.ts'),('宿主代理接口','Host Adapter'),('成员会话','Agent')],
        [(0,1,'dispatch：任务、依赖、能力目录',0),(1,2,'检查身份、任务范围与预算',0),(2,2,'排序、选模、预留任务租约',0),
         (2,1,'待执行动作写入 slots[].pending',1),(1,0,'动作 ID、成员、模型、推理档位',1),
         (0,3,'spawn_agent / resume_agent / send_input：创建或复用指定成员',0),(3,0,'实际 agentId、model、reasoning_effort 或失败原因',1),
         (0,1,'ack：动作 ID 与实际回执',0),(1,2,'acknowledge：对照实测配置',0),(2,1,'确认状态、成员及路由结果',1),
         (1,0,'receipts、inbox、等待提示',1),(0,4,'宿主回执匹配后，组长通知对应成员领取任务',0),
         (4,1,'next：本人身份与已知输入版本',0),(1,4,'claimed：任务范围、租约、上游结果和变更资料',1),
         (4,1,'renew 续租；finish 提交结果、检查证据与实际用量',0),(1,2,'结算预留，更新任务与反馈',0),
         (0,3,'close_agent：收到回收任务后，关闭已停止工作的成员',0),(3,0,'宿主返回关闭结果，组长据此确认回收动作',1),(0,1,'ack：确认关闭结果',0)],
        [['关键状态','触发条件','调度器处理'],['matched / mismatch','实际运行的模型和档位与派单一致 / 不一致','匹配后可领取；不匹配时标记成员 lost、释放任务并记为失败'],['await_event','成员均在执行，回执已确认，当前没有待处理消息','返回成员列表和最早租约到期时间；组长按宿主通知继续']])

def engine():
    begin('04-engine','后台快照执行引擎','实线：数据和调用　虚线：返工路径　执行状态保存在 jobs.state，审计记录写入 events')
    for i,(t,a,b,c) in enumerate([
        ('任务定义  spec.ts','project / read / write','固定原始文件、检查脚本、预期值','记录模块依赖、轮次与调用预算'),
        ('任务队列  store.ts','submit 保存 spec 与初始 state','claim 设置 token 与 lease','返回任务快照和上次保存的状态'),
        ('执行入口  engine.execute','核对任务原文及源文件版本','装载已完成任务、候选内容及用量','恢复未完成的开发或复核阶段'),
        ('模块计划  teams.ts','校验预设模块与已保存计划','分层任务使用 planModules','确定各模块可读和可写的文件')]):grid(i,0,t,a,b,c)
    for i,t in enumerate(['冻结','领取','计划']):link(i,0,t)
    for i,(t,a,b,c) in enumerate([
        ('模型适配  agent.ts','Codex 临时会话或 HTTP 请求','按角色提供 JSON 输出约束','解析文本、模型用量和结束状态'),
        ('路由与预算  routing / budget','目录中的模型及可选推理档位','先预留用量，调用后按实测结算','明确拒绝模型选项时重新选路'),
        ('上下文组装  prompt-budget.ts','读取模块范围和上游修改','按剩余额度组装任务与文件片段','同时在途的请求占用预留额度'),
        ('开发调度  execution-policy.ts','按依赖与写入范围组织任务','runDevelopers 控制并发窗口','可配对的任务由 developer-pairs 判断')]):grid(i,1,t,a,b,c)
    drop(3,0,'模块任务',-70)
    for i,t in enumerate(['请求','预算','资料']):link(i,1,t,True)
    for i,(t,a,b,c) in enumerate([
        ('开发结果  developer-commit','解析模型返回的文件内容','核对任务允许改动的路径','合并结果，更新任务完成记录'),
        ('生成候选  materialize','对照原始内容和必须保留的部分','写入 runs/ 下对应轮次目录','由任务定义和候选内容计算版本'),
        ('候选检查  check-recovery','比对已保存检查记录和当前版本','verify.ts 执行剩余的本地检查','汇总结果、退出码及实际观测值'),
        ('结果比较  spec.compare','逐项核对 expected 与 observed','检查版本是否在验证期间改变','分离未通过项与可用的检查证据')]):grid(i,2,t,a,b,c)
    drop(0,1,'结构化文件内容',-80)
    for i,t in enumerate(['写入','检查','观测值']):link(i,2,t)
    wire((1842,700),(1842,589),dash=True);text(1860,644,'失败项返工',19)
    for i,(t,a,b,c) in enumerate([
        ('补丁导出  report.ts','按任务 ID 查询可用交付版本','生成原始与修改后的两套文件','git diff --no-index 输出 changes.patch'),
        ('候选交付  Store.summary','保存候选目录、版本和证据','读取时重新核对来源与候选文件','当前有效版本才返回 delivery'),
        ('事务提交  Store.save','核对任务 token、租约和工作进程','写入复核意见及后继状态','将事件与状态在同一事务提交'),
        ('模型复核  review','输入原始需求、候选内容和检查证据','核对来源和候选目录仍为当前版本','根据复核结论完成、返工或暂停')]):grid(i,3,t,a,b,c)
    drop(3,2,'比较通过',-60)
    for i,t in enumerate(['导出','结果','复核']):link(i,3,t,True)
    wire((2056,1048),(2080,1048),(2080,510),(2056,510),dash=True)
    matrix(44,1190,[330,772,910],[49,55,55,55],[['状态','产生原因','保留的数据与后续处理'],['stale','任务来源、候选目录或执行计划发生变化','记录变化原因，原版本结果失效'],['blocked','复核需要补充信息，或当前执行条件不足','保存受阻原因和已有进度，等待处理'],['passed','候选通过检查和复核，提交时版本仍然匹配','保存 delivery 与审计记录，供状态查询和差异导出']]);end()

def db():
    begin('05-storage','SQLite 数据模型与事务边界','箭头从引用字段指向目标记录，表示程序维护的逻辑关联。PK：主键　UQ：唯一约束')
    group(34,111,1030,963,'原生工单　team-board.ts / room-state.ts')
    group(1091,111,975,963,'后台任务与进程登记　store.ts')
    def entity(x,y,w,t,*a):node(x,y,w,182,t,*a)
    entity(55,176,408,'participants　成员身份','PK  ticket  TEXT  凭据摘要','room  TEXT  工单 ID','member  TEXT  成员标识','索引：(room, member)')
    entity(636,176,408,'mailbox　成员信箱','PK  seq  INTEGER  消息序号','room, sender, recipient','ref, note  TEXT  引用和内容','UQ  room, sender, recipient, ref')
    entity(290,464,514,'rooms　工单主体','PK  id  TEXT','state  TEXT  保存 JSON 工单状态','任务池、预算、共享资料、质量历史','交接索引：resumeFrom、expires')
    entity(55,742,408,'room_drafts　历史正文','PK  (room, hash)','content  TEXT  稿件正文','同一工单内按内容摘要去重','WITHOUT ROWID')
    entity(636,742,408,'swarm_agents　代理映射','PK  agent  TEXT  忽略大小写','room  TEXT  工单 ID','member  TEXT  工单内成员','记录原生 Agent 与成员的对应关系')
    for a,b in [(259,365),(840,729)]:
        wire((a,358),(a,405),(b,405),(b,464));wire((a,742),(a,697),(b,697),(b,646))
    mid(548,402,'room → rooms.id',20);mid(548,696,'room → rooms.id',20)
    box(55,959,989,91);text(71,984,'starts　重复请求识别',22,0,True);text(71,1024,'PK key  /  room → rooms.id  /  spec：请求签名，用于核对重试参数',20)
    entity(1112,176,437,'jobs　任务快照','PK  id  TEXT；created, updated','status  TEXT；token  TEXT','lease  INTEGER  任务租约期限','spec, state  TEXT  定义与执行状态')
    entity(1613,176,432,'events　审计事件','PK  seq  INTEGER','id  TEXT  对应 jobs.id','at  INTEGER；kind  TEXT','detail  TEXT  事件内容')
    across(1613,1549,272)
    entity(1112,464,437,'daemon　后台实例','PK  id  INTEGER  单例记录','pid  INTEGER  进程号','until_ms  INTEGER  心跳期限','stop  INTEGER  停止请求')
    entity(1613,464,432,'daemon_runtime　运行版本','PK  id  INTEGER  单例记录','pid  INTEGER  进程号','manager, engine  程序与运行时','source, version  来源与版本')
    across(1613,1549,557);mid(1580,409,'新实例登记前，触发器清空旧的运行版本记录',20)
    entity(1112,742,437,'daemon_start　启动占位','PK  id  INTEGER','nonce  TEXT  本次启动标识','automatic  INTEGER  启动方式','until_ms  INTEGER  占位期限')
    entity(1613,742,432,'daemon_failure　启动失败','PK  id  INTEGER','code  TEXT  失败类型','at  INTEGER  记录时间','retryAt  INTEGER  允许重试时间')
    box(1112,959,933,91);text(1128,984,'daemon_policy　手动停机策略',22,0,True);text(1128,1024,'PK id  /  stopped INTEGER：自动恢复时检查手动停机标记',20)
    matrix(44,1111,[332,715,965],[52,59,59,59,59],[['数据库操作','配置或语句','作用范围'],['连接初始化','PRAGMA journal_mode=WAL；synchronous=FULL','同一数据目录下的多个 SQLite 连接共享状态；忙等待上限 5000 毫秒'],['写入事务','BEGIN IMMEDIATE；COMMIT / ROLLBACK','任务领取、状态变更和事件记录由事务协调；提交前重新核实租约'],['恢复诊断','BEGIN；读取进程登记和队列计数','在同一数据库快照中核对工作进程和任务，避免混用重启前后的状态'],['离线迁移','quick_check；VACUUM INTO；再次校验','复制到新文件，清理副本中的进程登记并切换为独立数据库文件']]);end()



def columns(groups,base=119,boxh=154,step=224):
    for i,(t,parts,arrows) in enumerate(groups):
        x=44+i*686;w=640
        group(x,base,w,step*(len(parts)-1)+boxh+80,t)
        for j,s in enumerate(parts):
            y=base+59+j*step;node(x+20,y,w-40,boxh,*s)
            if j<len(arrows):down(x+259,y+boxh,y+step,arrows[j])

def context():
    begin('06-context','上下文分区、计数缓存与用量统计','三列是独立的数据路径。左侧复用文件片段，中间复用本地计数，右侧读取模型用量。')
    columns([
      ('源码分区  source-core.mjs / sections.ts',[
      ('分区定义  inspectSections','项目路径、分区 ID 和源码查询 queries','dependsOn 指定前置分区，maxBytes 限制输出','每个分区可以带上次读取的 ifKey'),
      ('文件读取  inspectFiles','readSource 校验路径并读取本地文本','按行号、查找条件与范围生成片段','保留来源路径和是否截断的状态'),
      ('版本标识  key','组合查询、项目、片段和上游版本','输入或依赖变化时重新计算标识','截断导致资料不完整时返回空标识'),
      ('差量返回  ifKey / known','命中：返回 id 和 unchanged=true','未命中：返回分区正文与新的版本标识','调用端按 ID 合并新旧内容')],['读取范围','片段与依赖','比较上次标识']),
      ('本地 Token 计数  tokenizer.ts',[
      ('计数入口  countTokens','根据传入模型和文本集合确定计数范围','相同文本先去重，保留原输入位置','对文本计算摘要用于查找历史计数'),
      ('内存记录  receipts','按模型、编码和线程生命周期区分记录','sizes 保存文本摘要与 Token 数量','最多 512 条，达到上限时移除最早记录'),
      ('计算线程  token-worker.mjs','只向线程发送本轮缺少计数的文本','tiktoken 读取对应编码，返回各段数量','单次线程等待上限 2500 毫秒'),
      ('计数回填与资源释放','还原重复文本的计数和原始顺序','记录编码、映射情况和回退原因','后台空闲达到 120 秒时可释放计数线程')],['查询摘要','未命中部分','编码与各段计数']),
      ('请求与时间统计  performance.ts',[
      ('本地会话读取  local-meter.ts','按当前会话定位日志文件','perf rounds 读取末尾 2 MiB','在可用范围内定位上一完整轮'),
      ('事件匹配  flow.ts / timing.ts','匹配请求、用量、工具调用和返回事件','区分单独调用窗口与重叠窗口','保留缺测状态，避免以零代替缺失观测'),
      ('统计维度  FlowMeter','requests 记录模型请求，tools.rounds 记录窗口','cacheObservations 按缓存命中情况分组','firstTokenMs 对应整轮首响应时间'),
      ('汇总输出  localPerformance','clientHeadersMs：本地步骤到响应头的间隔','providerMs 和 billedCost 取决于上游证据','缺少配对事件时只返回能确认的统计项')],['日志事件','配对结果','分组统计'])])
    matrix(44,1054,[385,743,884],[56,83,83,83],[['对象','复用的内容','重新计算或重新读取的条件'],['源码分区','上次返回的完整正文，调用端保存','查询、完整文件摘要、分区范围或上游版本改变'],['计数工作线程','同一模型与编码下，已计算过的文本长度','更换模型、释放线程、摘要未命中或计数记录被淘汰'],['模型服务商的输入缓存','会话记录中报告的 cached_input_tokens','由服务商决定缓存命中；本地工具只读取返回的统计值']]);end()

def routing():
    begin('07-routing','任务依赖、并发控制与模型选择','原生调度器的三类输入：就绪任务、可用模型、成员占用情况')
    for x,t,rows in [(44,'任务描述  Task',['kind、files、after、owner、risk','complexity、needs、attempts','优先级、预计用量与依赖事实']), (730,'宿主能力  hostModels',['模型 ID、支持的推理档位','capabilities：能力声明','probes：同档实测；lifecycle：复用范围']), (1416,'运行状态  Swarm',['slots：成员、实际模型、待确认动作','tasks：执行中及已完成任务','feedback：近期结果与执行时间'])]:node(x,128,640,157,t,*rows)
    for x,t,rows in [(44,'依赖筛选  strategy.dispatchQueue',['收集已通过任务的 ID，检查所有 after','上游尚未完成的任务列入 blockedBy','orderReady 排列当前可执行的任务']), (730,'候选匹配  host.ts / assignment.ts',['合并宿主声明和可见模型目录','按 needs 筛选，排除已被明确拒绝的模型','根据任务复杂度计算最低目标档位']), (1416,'成员筛选  swarm.ts',['排除有在途动作或正在执行的成员','核对负责人、任务范围与复核独立性','比较实际配置、生命周期和已运行次数'])]:node(x,389,640,157,t,*rows)
    for i,s in enumerate(['任务依赖图','模型与档位集合','成员和运行记录']):down(315+686*i,285,389,s)
    for x,t,rows in [(44,'并发筛选  strategy.ts',['同一负责人在一批中只分配一项任务','写任务与重叠文件的其他任务分开执行','根据风险、近期结果和 maxAgents 限制并发']), (730,'配置选择  assignModel',['输出模型 ID 与 reasoning_effort','列出目标档位、候选集和选择原因','能力证据区分同档实测与仅声明']), (1416,'成员复用  locality / same',['优先选择满足要求且配置相同的空闲成员','结合共享输入和上游资料减少重复读取','单次使用的成员或运行满 6 次的成员需回收'])]:node(x,650,640,157,t,*rows)
    for i,s in enumerate(['就绪队列','满足能力的候选','空闲成员']):down(315+686*i,546,650,s)
    node(518,916,1064,137,'调度提交  assign / command','分配成员，预留预计用量，创建任务租约并设置 started=false。','把 actionId、宿主动作和模型配置写入待确认记录，随工单持久化。')
    wire((364,807),(364,879),(699,879),(699,916));wire((1736,807),(1736,879),(1401,879),(1401,916));down(1050,807,916,'所选模型与档位')
    mid(518,852,'可执行任务',19);mid(1574,852,'可复用或新建的成员',19)
    matrix(44,1092,[449,326,1237],[52,62,62,62,62],[['任务复杂度','目标推理档位','结构条件可提高最低复杂度'],['simple','medium','直接使用任务复杂度作为起点；未指定时通常从 standard 开始'],['standard','high','存在上游依赖，或涉及多个文件'],['complex','xhigh','复核任务、风险任务、至少两个依赖、至少五个文件或首次重试，满足任一条件即可'],['critical','max','同一任务已有至少两次执行尝试。最终配置还取决于可用模型和宿主能力。']]);end()

def recovery():
    begin('08-recovery','后台进程、任务租约与中断恢复','Store.reserveStart / register / claim / pulse / save　实线：调用或状态变更　虚线：条件分支')
    node(44,123,563,148,'启动来源  recovery.start','受管连接检查、提交任务、recover：自动模式','start：显式启动，可处理已核实的旧队列','调用 Store.reserveStart 读取当前状态')
    node(770,123,571,148,'启动判断  Store.readiness','核对模式、手动停止标记及进程存活状态','读取启动占位、已有队列和失败冷却期限','满足启动条件时生成 nonce 和截止时间')
    node(1504,123,552,148,'已有进程或需要核对','running：已有可用实例','starting / stopping：进程正在切换','review_jobs / review_worker：核对队列或进程')
    across(607,770,198,'启动请求');across(1341,1504,198,'返回状态',True)
    node(44,367,563,151,'进程心跳  store.beat','每秒检查进程归属和停止请求','续期后 daemon.until_ms 延长 12 秒','失去执行权时触发 AbortController')
    node(770,367,571,151,'启动工作进程  cli.ts serve','子进程核对 nonce、进程状态及启动方式','写入 daemon 与 daemon_runtime','调度循环在空闲时等待 650 毫秒')
    node(1504,367,552,151,'启动失败  daemon_failure','保存故障类型和下一次可重试时间','自动恢复在冷却期返回 cooldown','手动停止后自动检查返回 manual_stop')
    down(1055,271,367,'spawn + nonce');across(770,607,440,'登记心跳');across(1341,1504,440,'异常',True)
    node(44,629,563,151,'后台任务租约  store.pulse','引擎每秒核对任务身份并续租','token 匹配且任务未到期才更新 lease','后台任务租约期限为 12 秒')
    node(770,629,571,151,'领取任务  Store.claim','优先按 updated、created 时间排序','在写事务内分配新 token 和 lease','进入 running，写入 claimed 事件')
    node(1504,629,552,151,'过期任务恢复  lease_recovered','显式启动可重新领取已过期的 running 任务','保留已完成的任务状态并累计中断次数','恢复计数超过 3 时写入 blocked')
    down(1055,518,629,'事务领取');across(770,607,705,'分配 token');across(1504,1341,705,'显式恢复',True)
    node(44,884,563,148,'中断与停止  suspended','进程收到停止信号，执行引擎取消当前工作','满足归属检查时保存进度并重新排队','释放任务令牌，清理进程登记')
    node(770,884,571,148,'状态提交  Store.save','再次核对工作进程和任务令牌','在同一事务写入状态、事件和审计记录','终态清空 token，租约归零')
    node(1504,884,552,148,'检查进度恢复  check-recovery.ts','核对轮次、候选版本、结果摘要与事件','匹配时恢复完整结果或连续通过的前缀','从首项没有有效结果的检查继续')
    down(1055,780,884,'执行进度与结果');down(326,780,884,'中断信号',15,True);across(607,770,961,'保存进度',True);across(1504,1341,961,'检查结果')
    matrix(44,1070,[438,673,901],[53,63,63,63,63],[['状态或事件','来源','对应处理'],['queued / running','正常入队或领取','自动启动先检查原队列；发现未核实的在途任务时返回 review_jobs'],['check_retry','检查子进程未能启动','重新核对候选后只重试当前项；重复启动失败进入 blocked'],['reroute / retry','明确的模型配置拒绝或可恢复运行异常','在调用预算允许时重新排队；保存失败次数或排除项'],['stale / blocked / passed','版本变化、处理受阻或候选复核通过','结束本次领取；只有通过且仍然有效的候选可以导出补丁']]);end()

def quality():
    begin('09-quality','工单版本、证据与验收逻辑','quality.ts　左侧是验收依据，中间是判断模块，右侧是未通过的原因')
    specs=[
    (('用户要求和历史更正','wish、criteria、baseline、corrections','目标 W、标准 C、基线 B、更正 U','保留项 preserve 与明确预期 expected'),('验收要求  contract / plan','登记目标、成果范围和初始版本','appendCorrection 保留旧版并追加更正','通用单更正后重新确认执行范围'),('执行前提未满足','blocked：暂停或等待重新确认范围','context_incomplete：质量档案缺失','source_conflict：材料冲突尚未裁决')),
    (('当前文件与成果','交付文件及公共检查引用的文件','原始文件摘要、当前版本与保留项','通用单另含内联成果及计算规则'),('版本计算  inspect / current','读取文件并比较原始内容与预期','合并要求摘要、文件快照和成果摘要','生成本次验收的 revision'),('版本或内容有差异','missing_coverage：缺文件或预期未命中','quality_regression：必须保留的内容减少','stale：当前版本与原验收版本不符')),
    (('分项证据  findings','每条证据对应一个目标编号','文件引文、实测结果、证据与反例','通用单包含支持关系和场景试用结果'),('记录证据  assess','核对成员身份和提交时的 revision','检查引文能否在对应成果中找到','保存验收人、本版证据与历史记录'),('证据需要补充','insufficient_evidence：缺目标或检查记录','needs_rework：检查失败或结果不符','semantic_pending：结论仍有疑问')),
    (('复核与检查记录','公共检查需要有相应通过记录','独立复核需要对应成员的本版证据','定量结论关联复算依据或独立复核'),('综合判断  gate','只取当前版本仍有效的证据','核对目标覆盖、独立性和复算结果','生成验收状态及尚未解决的项目'),('需要其他核验','verification_required：定量依据不足','review_required：需要非作者复核','knowledge_changed：绑定的资料版本改变'))]
    for j,parts in enumerate(specs):
        y=130+j*257
        for x,k in [(44,0),(759,1),(1474,2)]:node(x,y,582,164,*parts[k])
        across(626,759,y+81,['登记','核对','提交','复核'][j]);across(1341,1474,y+81,'未满足',True)
        down(1050,y+164,y+257,['要求版本','revision','有效证据','verified'][j])
    node(759,1158,582,166,'验收结果与交付记录','单人：finish + closeAfter 合并验收与结单','多人：成员回收后由组长 accept、close','保存通过版本，后续按当前版本核对交付状态')
    node(44,1158,582,166,'重验入口  qualityView','读取新版本与未满足项','修订成果后，重新核对发生变化的部分','新版评审记录保留对应的版本标识')
    node(1474,1158,582,166,'交付检查  delivered','读取工单保存的验收版本','核对当前目标、文件和成果版本','匹配时返回 delivered=true')
    across(1341,1474,1241,'核实版本');wire((336,1158),(336,1106),(718,1106),(718,1017),(759,1017),dash=True);mid(488,1085,'修订后重验',19)
    end()

def pipeline():
    begin('10-pipeline','本地验证管线与版本依赖图','pipeline.ts　箭头表示输入依赖或调用；表格列出各执行模式实际覆盖的范围')
    for x,t,a,b,c in [(44,'模板与公共输入','template 或 templateRef + 摘要','packageVersion、inputs、expected','登记全局资料层和命名阶段'),(730,'阶段输入与测试清单','阶段 ID、inputs、tests、layers','after 仅引用前面定义的阶段','核对重复测试、文件范围及清单数量'),(1416,'资料分区与源文件','读取声明的文件并缓存本次内容','计算文件摘要与各层的 layerKey','读取不完整时返回 truncated')]:node(x,127,640,154,t,a,b,c)
    for x,t,a,b,c in [(44,'公共版本  common','计划摘要 + 共享文件摘要','加入全局资料层的版本标识','公共输入变化会影响全部阶段'),(730,'阶段版本  versions[id]','公共版本 + 阶段 ID + 测试和输入摘要','加入引用分区与直接上游的版本','上游变化沿 after 传递到下游'),(1416,'选取执行范围  affected','对比上次完整通过的 since.versions','impact 只选择受影响的阶段','full 保留模板中声明的完整清单')]:node(x,392,640,154,t,a,b,c)
    down(364,281,392,'公共输入');down(1050,281,392,'阶段定义');wire((1736,281),(1736,336),(1275,336),(1275,392));mid(1510,312,'文件和分区版本',19)
    across(684,730,469);across(1370,1416,469)
    node(44,668,640,154,'验证结果  result','stages：已执行的阶段及计数','blocked：被未通过的上游阻断的阶段','remaining / omitted：未处理或未选取的阶段')
    node(730,668,640,154,'单阶段测试  batch.verify','以 node --test 运行明确指定的测试','汇总通过、失败、取消、跳过和待办数量','运行后再次检查全部锁定输入')
    node(1416,668,640,154,'执行前检查  pin / valid','检查预检锁、项目目录和输入摘要','按模板声明顺序执行选中的阶段','发行 gate 先运行副本升级与还原演练')
    down(1736,546,668,'选中的阶段');across(1416,1370,748);across(730,684,748)
    wire((1050,546),(1050,611),(1516,611),(1516,668));mid(1291,588,'完整计划版本锁',19)
    matrix(44,880,[287,593,1132],[52,62,62,62,62,62,62,62],[['模式或策略','所需输入','输出与停止条件'],['preview','模板和源文件','返回 pin、分区与受影响阶段；在执行测试前核实输入。'],['full','完整阶段清单','全部阶段通过才生成 baseline，包含计划和每个阶段的版本。'],['impact','带历史基线的阶段版本','只执行变化范围；按结果区分部分执行、无变化和失败。'],['rehearse','发行模板、独立的 prior 基线目录','在临时副本验证升级与还原，比较基线和候选摘要。'],['gate','核准模板引用、pin、prior','完成还原演练后再次核对输入，再执行完整测试。'],['independent','非发行 full；各阶段显式声明 after','独立分支可继续收集失败项，依赖失败项的下游写入 blocked。'],['强制停止','输入变化、取消、执行器异常或计数缺失','立即停止，返回已经执行的结果和剩余阶段；本轮不生成成功基线。']]);end()

def platform():
    begin('11-platform','跨宿主协作与多模型执行','上半部：客户端管理成员　下半部：工作台后台调用已授权模型')
    node(44,135,440,169,'主导者  manager_team','提供成员范围、任务与并发上限','工具客户端绑定主导者身份','成员票据不随调度动作传递')
    node(570,135,443,169,'宿主适配  host-adapter.ts','models 返回模型与推理档位','dispatchOnce 请求一批动作','每批最多六项，不自动循环')
    node(1100,135,437,169,'任务池  swarm.ts','检查依赖、可用成员与任务租约','按成员实际能力生成待执行动作','以 actionId 关联分配和回执')
    node(1628,135,428,169,'成员接口  HostAdapter','create / resume / notify / close','以宿主实际结果为准','成员凭自己的票据领取任务')
    across(484,570,215,'调用');across(1013,1100,215,'派单');across(1537,1628,215,'动作')
    node(44,403,440,153,'未确认的动作','宿主异常：保留 pending','批量确认失败：保留 unconfirmed','核实原动作，避免重复创建成员')
    node(570,403,443,153,'回执处理  dispatchOnce','按动作 ID 汇总已确认结果','不使用申请值代替实际配置','将可确认的动作合并到一次 ack')
    node(1100,403,437,153,'工单事务  team-board.ts','核对成员 ID、实际模型和档位','不匹配或未核实：标记 lost','确认后按任务状态继续或回收')
    node(1628,403,428,153,'宿主执行结果','成功：成员 UUID 与实际配置','失败：明确未执行及原因类别','未知：不得发送虚构的失败回执')
    down(1842,304,403,'执行结果');wire((1628,477),(1584,477),(1584,354),(791,354),(791,403));mid(1183,335,'宿主实际回执',19)
    across(570,484,481,'待核实',True);across(1013,1100,481,'ack')
    line(44,616,2056,616,1.5,True);text(44,653,'后台执行通道：不调用宿主的成员创建接口',24,1350,True)
    node(44,704,440,168,'配置读取  provider-config.ts','模型地址、角色与凭据变量名','配置摘要绑定数据目录和进程','任务数据不能指定新服务地址')
    node(570,704,443,168,'角色路由  routing.ts','lead / owner / developer / review','角色映射到已授权的唯一别名','已声明档位不足时停止派单')
    node(1100,704,437,168,'后台执行  engine.ts','读取允许进入角色快照的文件','加入输出结构并核对输入预算','预留额度，保存 dispatch 事件')
    node(1628,704,428,168,'传输适配  providers.ts','chat：Bearer，JSON 对象模式','messages：密钥头，文本内容块','非流式 POST，不跟随重定向')
    across(484,570,788,'目录');across(1013,1100,788,'绑定');across(1537,1628,788,'请求')
    node(1628,975,428,165,'响应检查','状态码、大小、结束原因','检查单条内容和 JSON 字段类型','拒绝工具调用与实际模型不符')
    node(1100,975,437,165,'结果登记  engine.ts','按 instance 结算本次调用','记录结构摘要与模型匹配情况','有效结果进入本地业务验收')
    node(570,975,443,165,'独立检查  verify.ts','在候选目录执行授权检查','核对预期值并绑定候选版本','复核通过后允许导出补丁')
    node(44,975,440,165,'用量与估价  byModel','按 provider 与模型别名分组','区分调用耗时与实际用量','价格或计量依据不足时不估价')
    down(1842,872,975,'响应');across(1628,1537,1050,'结果');across(1100,1013,1050,'候选')
    wire((1318,1140),(1318,1200),(263,1200),(263,1140));mid(801,1180,'派单记录与完成回执按 instance 关联',19)
    matrix(44,1240,[366,768,878],[48,55,55],[['边界','输入','行为'],['未配置 HTTP 服务','默认 Codex 运行时','沿用原有模型发现和调用路径；不自动切换到 HTTP 服务。'],['显式配置 HTTP 服务','本机配置、服务凭据变量与角色快照','按配置隔离任务队列；协议或身份检查失败时不跨服务重发。']]);end()

if __name__=='__main__':
    for draw in (runtime,mcp,swarm,engine,db,context,routing,recovery,quality,pipeline,platform):draw()
    pdf.set_toc(toc);pdf.set_metadata({'title':'AI-Manager 13.0.0 技术架构','author':'AI-Manager MCP'})
    pdf.subset_fonts();pdf.save(ROOT/'atlas.pdf',deflate=True,garbage=4);pdf.close()
