#!/usr/bin/env python3
"""Short serial local voice matrix using the real product browser and SFU."""
import argparse, csv, shutil, zipfile, fcntl, hashlib, html, importlib.util, json, os, signal, statistics, subprocess, sys
from datetime import datetime, UTC
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'scripts'))
from rtc_report_labels import metric_label
from rtc_telemetry import extended_summary
spec=importlib.util.spec_from_file_location('simulation_report',ROOT/'scripts/rtc-simulation-report.py')
sim=importlib.util.module_from_spec(spec);spec.loader.exec_module(sim)
def now(): return datetime.now(UTC).isoformat()
def write(p,v):
 t=p.with_suffix(p.suffix+'.new');t.write_text(json.dumps(v,ensure_ascii=False,indent=2));t.replace(p)
def opt(cmd,k,v):
 if k in cmd:cmd[cmd.index(k)+1]=str(v)
 else:cmd.extend([k,str(v)])
PHASE_OPTIONS = {
 '--seconds': ('steady_seconds', 120),
 '--warmup': ('warmup_seconds', 30),
 '--baseline-seconds': ('baseline_seconds', 15),
 '--post-leave-seconds': ('post_leave_seconds', 30),
}

def voice_command(base, plan, case=None):
 """The voice protocol owns media mode and phase durations, not the base argv."""
 command=[arg for arg in base if arg != '--audio-only']
 command.append('--audio-only')
 for flag,(field,default) in PHASE_OPTIONS.items():
  # Normalize repeated options too: argparse uses the final occurrence.
  while flag in command:
   index=command.index(flag);del command[index:index+2]
  opt(command,flag,plan.get(field,default))
 if case is not None:
  for flag,value in [('--members',case['participants']),('--robot-audio-scene',case['scene']),('--loss-percent',case['loss'])]:opt(command,flag,value)
 return command

def add_audio_rates(root,row):
 files=list((root/'browser').glob('*-alice.json'))
 if not files:return
 samples=json.loads(files[0].read_text()).get('samples',[])
 for direction,typ,field in [('send','outbound-rtp','bytesSent'),('receive','inbound-rtp','bytesReceived')]:
  values=[]
  for first,last in zip(samples,samples[1:]):
   elapsed=(datetime.fromisoformat(last['utc'])-datetime.fromisoformat(first['utc'])).total_seconds()
   if elapsed<=0:continue
   old={(r['peerIndex'],r['id']):r for r in first['reports'] if r['type']==typ and r.get('kind')=='audio'}
   deltas=[]
   for r in last['reports']:
    if r['type']!=typ or r.get('kind')!='audio' or field not in r:continue
    prior=old.get((r['peerIndex'],r['id']))
    if prior is not None and field not in prior:continue
    baseline=prior[field] if prior is not None else 0
    # A new receiver appeared since the previous sample: its initial bytes
    # belong to this interval too. Omitting them hides traffic during churn.
    if r[field]>=baseline:deltas.append(r[field]-baseline)
   if deltas:values.append(sum(deltas)*8e-6/elapsed)
  if values:
   for stat,value in [('mean',statistics.mean(values)),('min',min(values)),('peak',max(values)),('p95',sorted(values)[int((len(values)-1)*.95)])]:row[f'client_audio_{direction}_mbps_{stat}']=value

def metric_range(row,mean,peak):
 minimum=mean.replace('_mean','_min')
 return f'{row[minimum]:.3f}–{row[peak]:.3f}' if minimum in row and peak in row else ''

def report(out,plan):
 rows=[]
 scene_order={'single':0,'rotating-four':1,'quarter':2,'all':3}
 ordered_cases=sorted(plan['cases'],key=lambda c:(c['participants'],scene_order.get(c['scene'],9),c.get('loss',0)))
 for case in ordered_cases:
  if not case.get('run'):continue
  root=out.parent/case['run']
  try:
   row=sim.load_run(root)[0]
  except Exception as error:
   case['report_error']=str(error);continue
  summary=root/'browser-summary.csv'
  if summary.exists():
   for k,v in next(iter(csv.DictReader(summary.open())),{}).items():
    if k in {'members','quality'} or v in {'','unsupported'}:continue
    try:row[k]=float(v)
    except ValueError:row[k]=v
  media=list((root/'browser').glob('*-alice.json'))
  if media:row.update(extended_summary(root,json.loads(media[0].read_text()).get('samples',[])))
  add_audio_rates(root,row)
  row.update(case_id=case['id'],scene=case['scene'],case_status=case['status'])
  for k in list(row):
   if row[k] is None or row[k]=='unsupported' or any(x in k for x in ['video','fps','dimensions','presented','decode_fps','encode_fps','dut_capture','freeze','target_resolution','robot_video']):row.pop(k,None)
  rows.append(row)
 rows.sort(key=lambda r:(r['participants'],scene_order.get(r['scene'],9),r.get('loss_percent',0)))
 write(out/'results.json',rows);write(out/'matrix.json',plan)
 if rows:
  keys=list(dict.fromkeys(k for r in rows for k,v in r.items() if isinstance(v,(str,int,float,bool))))
  with (out/'comparison.csv').open('w') as f:
   w=csv.DictWriter(f,fieldnames=keys,extrasaction='ignore');w.writeheader();w.writerows(rows)
  with (out/'comparison-zh.csv').open('w') as f:
   mapped=[]
   for r in rows:
    record={}
    for k,v in r.items():
     if not isinstance(v,(int,float)):continue
     try:label,unit=metric_label(k)
     except ValueError:continue
     record[label+(f'（{unit}）' if unit else '')]=v
    mapped.append(record)
   fields=list(dict.fromkeys(k for r in mapped for k in r))
   writer=csv.DictWriter(f,fieldnames=fields);writer.writeheader();writer.writerows(mapped)
 def fmt(v):return f'{v:.3f}' if isinstance(v,(int,float)) else html.escape(str(v))
 def val(r,k):return fmt(r[k]) if k in r else ''
 scenes={'rotating-four':'四人轮换','single':'单人发言','quarter':'约四分之一发言','all':'全员发言'}
 text='''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>语音会议全量压测</title><style>body{font:14px system-ui;margin:24px;color:#253047;background:#f5f7fa}section{background:white;padding:18px;margin:16px 0;border-radius:10px}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}th,td{padding:9px;border:1px solid #dce1e8;text-align:right}th{position:sticky;top:0;background:#eef2f8}h1,h2{font-weight:600}small{color:#657087}svg{width:100%;height:220px}details{margin:12px 0}</style><h1>语音会议全量压测</h1>'''
 done=sum(c['status'] in ('completed','failed') for c in plan['cases'])
 text+=f'<p>本批进度：{done}/{len(plan["cases"])}；状态：{html.escape(plan["status"])}；更新：{now()}</p>'
 text+=f'<section>本机单宿主：真实 Chrome 产品语音会议观察端、Linux SFU／数据库／业务与固定语音机器人。机器人收包但不解码；不能推断百台真实终端或公网容量。Opus 24 kbps，DTX／RED 沿用产品配置，最多16路活跃麦克风。每组空闲基线{plan.get("baseline_seconds",15)}秒、预热{plan.get("warmup_seconds",30)}秒、稳态{plan.get("steady_seconds",120)}秒；离会连续确认清理完成后结束，最多{plan.get("post_leave_seconds",30)}秒。全员发言按实际产品订阅上限运行，不要求同时听见100路。弱网为 SFU 出口3%随机丢包。音频播放与解码能量有验证，未做人工盲听或长稳验收。</section>'
 metrics=[('all_browsers_cpu_cores','客户端 CPU','cores'),('all_browsers_rss_sum','客户端内存','MiB'),('client_audio_send_mbps','客户端音频上行','Mbps'),('client_audio_receive_mbps','客户端音频下行','Mbps'),('sfu_cpu','服务端 CPU','cores'),('sfu_memory','服务端内存','MiB'),('steady_sfu_incoming_mbps','服务端入口带宽','Mbps'),('steady_sfu_outgoing_mbps','服务端出口带宽','Mbps')]
 cols=[('all_browsers_cpu_cores_mean','all_browsers_cpu_cores_peak'),('all_browsers_rss_sum_mean_mib','all_browsers_rss_sum_peak_mib'),('client_audio_send_mbps_mean','client_audio_send_mbps_peak'),('client_audio_receive_mbps_mean','client_audio_receive_mbps_peak'),('sfu_cpu_mean_cores','sfu_cpu_peak_cores'),('sfu_memory_mean_mib','sfu_memory_peak_mib'),('steady_sfu_incoming_mbps_mean','steady_sfu_incoming_mbps_peak'),('steady_sfu_outgoing_mbps_mean','steady_sfu_outgoing_mbps_peak')]
 labels=['CPU','内存','音频上行带宽','音频下行带宽','CPU','内存','媒体入口带宽','媒体出口带宽']
 text+='<style>.comparison{table-layout:fixed;font-size:12px}.comparison th,.comparison td{padding:8px 5px;overflow-wrap:anywhere}.comparison .groups th{height:36px;box-sizing:border-box;text-align:center;background:#edf2fa;top:0}.comparison .columns th{top:36px}.comparison th[rowspan]{text-align:left}.comparison .server-divider{border-left:2px solid #8ba0bf}.comparison .groups .server-divider{background:#edf5f5}.comparison small{display:block;font-size:11px;margin-top:4px}.comparison .main-value{font-size:13px;font-weight:600}</style>'
 text+='<section><h2>客户端与服务端资源</h2><p>表格展示平均值，下方为稳态采样最低值–峰值。客户端为浏览器进程树CPU／RSS及音频RTP带宽；服务端为SFU容器CPU／内存及媒体入口／出口带宽。CPU 1 core=单核满载，RSS可能重复计算共享页。百人场景按配置发言人数从少到多排序，相同发言规模按丢包率排序。</p>'
 if plan.get('report_revision_note'):text+='<p>'+html.escape(plan['report_revision_note'])+'</p>'
 for stat,title in [(0,'平均指标')]:
  text+=f'<h3>{title}</h3><table class="comparison" id="comparison-{stat}"><colgroup><col style="width:18%">'+('<col style="width:10.25%">'*8)+'</colgroup><thead><tr class="groups"><th rowspan="2">参会人数／场景</th><th colspan="4">客户端</th><th colspan="4" class="server-divider">服务端（SFU）</th></tr><tr class="columns">'
  for i,((_,_,unit),label) in enumerate(zip(metrics,labels)):
   divider=' class="server-divider"' if i==4 else ''
   text+=f'<th{divider}>{label}<br><small>{unit}</small></th>'
  text+='</tr></thead><tbody>'
  for r in rows:
   label=f'{r["participants"]}／{scenes[r["scene"]]}／{r["loss_percent"]}% 丢包'
   if not any(a in r or b in r for a,b in cols):
    text+=f'<tr><td>{label}</td><td colspan="8">本次未进入有效稳态采样；失败原因见运行记录</td></tr>'
    continue
   text+='<tr><td>'+label+'</td>'
   for i,(a,b) in enumerate(cols):
    divider=' class="server-divider"' if i==4 else ''
    value=val(r,(a,b)[stat]);span=metric_range(r,a,b)
    text+=f'<td{divider}><span class="main-value">{value}</span><small title="稳态采样最低值至峰值">{span}</small></td>'
   text+='</tr>'
  text+='</tbody></table>'
 text+='</section><section><h2>人数与资源曲线</h2><p>四人轮换场景；悬停实测点查看人数与数值。</p>'
 base=[r for r in rows if r['scene']=='rotating-four' and r['loss_percent']==0]
 for (_,title,unit),(key,_) in zip(metrics,cols):
  pts=[r for r in base if isinstance(r.get(key),(int,float))]
  if not pts:continue
  mx=max(r[key] for r in pts) or 1
  coords=[(45+(r['participants']-2)/98*900,180-r[key]/mx*150,r) for r in pts]
  text+=f'<h3>{title}（{unit}）</h3><svg viewBox="0 0 1000 220"><path d="M45 20V180H970" fill="none" stroke="#999"/><polyline fill="none" stroke="#5167d5" points="'+ ' '.join(f'{x},{y}' for x,y,r in coords)+'"/>'
  for x,y,r in coords:text+=f'<circle cx="{x}" cy="{y}" r="5" fill="#5167d5"><title>{r["participants"]}人：{r[key]:.3f} {unit}</title></circle><text x="{x}" y="205" text-anchor="middle">{r["participants"]}</text>'
  text+='</svg>'
 text+='</section><section><h2>音频质量、资源与原始实测明细</h2>'
 for r in rows:
  text+=f'<details><summary>{r["participants"]}人／{scenes[r["scene"]]}／丢包{r["loss_percent"]}%</summary>'
  root=out.parent/r['run'];check=root/'browser/audio-only-validation.json'
  text+=f'<p>执行：{r["case_status"]}；无视频及解码检查：'+('已验证' if check.exists() else '证据未齐')+'</p>'
  used=set()
  for title,pred in [('音频与网络',lambda k:k.startswith(('audio_','client_audio','candidate','selected_candidate','send_mbps','receive_mbps'))),('客户端',lambda k:k.startswith(('all_browsers','js_','client_')) and not k.startswith('client_audio')),('服务端、发生器与数据库',lambda k:k.startswith(('sfu_','steady_sfu','generator_','db_','robot_','business_'))),('其他采集数据',lambda k:True)]:
   table=[]
   for k,v in r.items():
    if k in used or not isinstance(v,(int,float)) or not pred(k):continue
    try:label,unit=metric_label(k)
    except ValueError:continue
    unit={'核':'cores','兆比特/秒':'Mbps','毫秒':'ms','秒':'s'}.get(unit,unit)
    table.append(f'<tr><td>{label}</td><td>{fmt(v)}</td><td>{unit}</td></tr>');used.add(k)
   if table:text+=f'<details><summary>{title}</summary><table><tr><th>指标</th><th>实测值</th><th>单位</th></tr>'+''.join(table)+'</table></details>'
  text+='</details>'
 text+='</section><section><h2>运行记录</h2>'+''.join(f'<p>{c["id"]}：{c["status"]} {html.escape(c.get("error",c.get("report_error","")))}</p>' for c in plan['cases'])+'</section></html>'
 (out/'report.html').write_text(text)
def source_files(command):
 files=set()
 for base in ['scripts','client/shared','client/web/src/features/rtc','client/web/tests/browser','server','deploy/livekit','deploy/rtc-simulation']:
  files.update(p for p in (ROOT/base).rglob('*') if p.is_file() and
               p.suffix in {'.py','.mjs','.ts','.tsx','.go','.mod','.sum','.json','.yaml','.yml','.patch','.html'} and
               not any(part in {'node_modules','.git','__pycache__'} for part in p.relative_to(ROOT).parts))
 files.update(ROOT/name for name in ['deploy/livekit/Dockerfile','deploy/rtc-simulation/Dockerfile','client/web/package.json','client/web/pnpm-lock.yaml'])
 if '--test-binary' in command:
  binary=ROOT/command[command.index('--test-binary')+1]
  files.update([binary.with_suffix('.sources.json'),binary.with_suffix('.build.json')])
 return sorted(files)

def source_hashes(files):
 return {str(p.relative_to(ROOT)):hashlib.sha256(p.read_bytes()).hexdigest() for p in files}

def inspect_environment(command):
 tools=command[command.index('--tools-image')+1] if '--tools-image' in command else 'magicchat/rtc-simulation-tools:local'
 images=[command[command.index('--sfu-image')+1],tools,'postgres:17-alpine']
 environment={'images':{name:json.loads(subprocess.check_output(['docker','image','inspect',name]))[0]['Id'] for name in images},
              'browser_version':subprocess.check_output([command[command.index('--browser-executable')+1],'--version'],text=True).strip()}
 # Source receipts alone do not prove the executable or input media is unchanged.
 inputs=[]
 for flag in ['--test-binary','--audio-file']:
  if flag in command:inputs.append(ROOT/command[command.index(flag)+1])
 if '--reuse-media-from' in command:
  inputs.extend(p for p in (ROOT/command[command.index('--reuse-media-from')+1]).rglob('*') if p.is_file())
 environment['input_sha256']={str(p):hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(set(inputs))}
 return environment

def verify_resume(output, command, frozen, environment):
 """Reject incompatible inputs before touching any saved evidence or case state."""
 for name,current in [('command.json',command),('freeze.json',frozen),('environment.json',environment)]:
  path=output/name
  if not path.is_file() or json.loads(path.read_text())!=current:
   raise ValueError(f'{name} differs from the saved batch; create a new output directory')

def main(argv=None):
 parser=argparse.ArgumentParser(description=__doc__)
 parser.add_argument('--resume',action='store_true')
 parser.add_argument('--base-command',type=Path,required=True)
 parser.add_argument('--output',type=Path,required=True)
 args=parser.parse_args(argv)
 out=args.output.resolve();out.mkdir(parents=True,exist_ok=True)
 with (out.parent/'simulation-matrix.lock').open('w') as lock:
  fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
  cmd=json.loads(args.base_command.read_text())
  if not isinstance(cmd,list) or len(cmd)<2 or not cmd[1].endswith('scripts/rtc-simulate.py'):
   parser.error('base command must be an rtc-simulate.py argv')
  cmd[0]=sys.executable
  cases=[{'id':f'{n}p-rotating','participants':n,'scene':'rotating-four','loss':0,'status':'pending'} for n in [2,9,16,25,50,75,100]]
  cases += [{'id':f'100p-{scene}-loss{loss}','participants':100,'scene':scene,'loss':loss,'status':'pending'} for scene,loss in [('single',0),('quarter',0),('all',0),('rotating-four',3)]]
  plan={'status':'running','started_utc':now(),'cases':cases,'steady_seconds':120,'warmup_seconds':30,'baseline_seconds':15,'post_leave_seconds':30,'scope':'local single host voice meeting'}
  if args.resume:
   plan=json.loads((out/'matrix.json').read_text());cases=plan['cases']
   if plan['status']=='running' or any(case['status']=='running' for case in cases):
    parser.error('previous runner or case still marked running; inspect and finalize it before resuming')
  elif any((out/name).exists() for name in ['matrix.json','command.json','freeze.json','environment.json','source-snapshot.zip']):
   parser.error('output already contains a batch; use --resume or a new output directory')
  for field,default in PHASE_OPTIONS.values():plan.setdefault(field,default)
  cmd=voice_command(cmd,plan)
  files=source_files(cmd)
  frozen=source_hashes(files)
  environment=inspect_environment(cmd)
  if args.resume:
   try:verify_resume(out,cmd,frozen,environment)
   except ValueError as error:parser.error(str(error))
   # Keep the original command, freeze, environment and source snapshot intact.
   plan.update(status='running',resumed_utc=now())
   plan.pop('error',None)
  else:
   write(out/'freeze.json',frozen);write(out/'command.json',cmd)
   write(out/'environment.json',environment)
   with zipfile.ZipFile(out/'source-snapshot.zip','w',zipfile.ZIP_DEFLATED) as archive:
    for source in files:archive.write(source,source.relative_to(ROOT))
  child=None
  interrupted=False
  active_case=None
  def stop(sig,frame):raise KeyboardInterrupt
  previous_handlers={sig:signal.signal(sig,stop) for sig in [signal.SIGTERM,signal.SIGINT]}
  try:
   for case in cases:
    if case['status']!='pending':continue
    if source_hashes(source_files(cmd))!=frozen:raise RuntimeError('source changed during batch')
    if inspect_environment(cmd)!=environment:raise RuntimeError('image, browser, binary or media changed during batch')
    if shutil.disk_usage(ROOT).free<15*1024**3:raise RuntimeError('less than 15 GiB free')
    active_case=case
    case.update(status='running',started_utc=now())
    report(out,plan);print('START',case['id'],flush=True)
    actual=voice_command(cmd,plan,case)
    with (out/(case['id']+'.log')).open('w') as log:
     child=subprocess.Popen(actual,cwd=ROOT,stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
     code=child.wait(timeout=900)
    child=None
    case.update(status='completed' if code==0 else 'failed',exit_code=code,finished_utc=now())
    for line in (out/(case['id']+'.log')).read_text().splitlines():
     if line.startswith('ARTIFACTS='):case['run']=Path(line.split('=',1)[1]).name
    report(out,plan);print('END',case['id'],code,flush=True)
    active_case=None
    if case is cases[0] and code!=0:raise RuntimeError('two-person audio calibration failed')
   plan['status']='completed'
  except (Exception,KeyboardInterrupt) as error:
   interrupted=isinstance(error,KeyboardInterrupt)
   if active_case is not None:
    active_case.update(status='interrupted' if interrupted else 'failed',error=repr(error),finished_utc=now())
   plan.update(status='blocked',error=repr(error))
   if child and child.poll() is None:
    child.send_signal(signal.SIGINT)
    try:child.wait(timeout=60)
    except subprocess.TimeoutExpired:child.kill();child.wait()
   print('BLOCKED',repr(error),flush=True)
  finally:
   for sig,handler in previous_handlers.items():signal.signal(sig,handler)
   plan['finished_utc']=now();report(out,plan)
  if interrupted:return 130
  return 0 if plan['status']=='completed' and all(case['status']=='completed' for case in cases) else 1

if __name__=='__main__':sys.exit(main())
