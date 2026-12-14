import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec=importlib.util.spec_from_file_location('audio_matrix',Path(__file__).with_name('rtc-audio-matrix.py'))
matrix=importlib.util.module_from_spec(spec);spec.loader.exec_module(matrix)

class AudioRateTests(unittest.TestCase):
 def test_new_and_existing_receivers_both_contribute_without_counting_retired_bytes_twice(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=Path(tmp);(root/'browser').mkdir()
   def row(id,n):return dict(peerIndex=0,id=id,type='inbound-rtp',kind='audio',bytesReceived=n)
   samples=[dict(utc='2026-01-01T00:00:00+00:00',reports=[row('old',1000)]),dict(utc='2026-01-01T00:00:01+00:00',reports=[row('old',1200),row('new',800)]),dict(utc='2026-01-01T00:00:02+00:00',reports=[row('old',1200),row('new',1800)])]
   (root/'browser/360p-alice.json').write_text(json.dumps(dict(samples=samples)))
   result={};matrix.add_audio_rates(root,result)
   self.assertAlmostEqual(result['client_audio_receive_mbps_mean'],.008)
   self.assertAlmostEqual(result['client_audio_receive_mbps_peak'],.008)


class VoiceProtocolTests(unittest.TestCase):
 def test_documented_video_base_is_normalized_to_voice_protocol(self):
  base=['python','scripts/rtc-simulate.py','--host-ip','192.0.2.1','--video-profile','layout']
  plan={'steady_seconds':120,'warmup_seconds':30,'baseline_seconds':15,'post_leave_seconds':30}
  command=matrix.voice_command(base,plan,{'participants':100,'scene':'all','loss':0})
  self.assertIn('--audio-only',command)
  for flag,(field,default) in matrix.PHASE_OPTIONS.items():
   self.assertEqual(command[command.index(flag)+1],str(plan[field]))
  self.assertEqual(command[command.index('--members')+1],'100')
  self.assertEqual(command[command.index('--robot-audio-scene')+1],'all')
  self.assertNotIn('--audio-only',base)

 def test_conflicting_base_durations_cannot_override_plan_and_resume_values(self):
  base=['python','scripts/rtc-simulate.py','--audio-only','--audio-only',
        '--seconds','300','--seconds','600','--warmup','10',
        '--baseline-seconds','0','--post-leave-seconds','120']
  plan={'steady_seconds':90,'warmup_seconds':20,'baseline_seconds':5,'post_leave_seconds':10}
  command=matrix.voice_command(base,plan)
  self.assertEqual(command.count('--audio-only'),1)
  for flag,(field,default) in matrix.PHASE_OPTIONS.items():
   self.assertEqual(command.count(flag),1)
   self.assertEqual(command[command.index(flag)+1],str(plan[field]))
  self.assertEqual(matrix.voice_command(command,plan),command)

 def test_all_launched_cases_and_saved_command_use_recorded_voice_phases(self):
  from unittest.mock import patch
  import sys
  with tempfile.TemporaryDirectory() as tmp:
   root=Path(tmp);out=root/'batch';base=root/'base.json'
   base.write_text(json.dumps(['python','scripts/rtc-simulate.py','--sfu-image','test-sfu','--browser-executable','chrome']))
   launched=[]
   class Child:
    def __init__(self,command,**kwargs):launched.append(command)
    def wait(self,**kwargs):return 0
    def poll(self):return 0
   def inspect(command,**kwargs):
    return 'Chrome test' if command[-1]=='--version' else b'[{"Id":"test-image"}]'
   def save_report(output,plan):matrix.write(output/'matrix.json',plan)
   with patch.object(sys,'argv',['rtc-audio-matrix.py','--base-command',str(base),'--output',str(out)]), \
        patch.object(matrix.subprocess,'Popen',Child), \
        patch.object(matrix.subprocess,'check_output',side_effect=inspect), \
        patch.object(matrix.zipfile,'ZipFile'), \
        patch.object(matrix.signal,'signal'), \
        patch.object(matrix.shutil,'disk_usage',return_value=type('Disk',(),{'free':20*1024**3})()), \
        patch.object(matrix,'report',side_effect=save_report):
    matrix.main()
   plan=json.loads((out/'matrix.json').read_text())
   saved=json.loads((out/'command.json').read_text())
   self.assertEqual(plan['status'],'completed')
   self.assertEqual(len(launched),11)
   self.assertIn('--audio-only',saved)
   for command,case in zip(launched,plan['cases']):
    self.assertEqual(command,matrix.voice_command(saved,plan,case))
    for flag,(field,default) in matrix.PHASE_OPTIONS.items():
     self.assertEqual(command[command.index(flag)+1],str(plan[field]))

 def test_report_phase_description_uses_plan_values(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=Path(tmp)
   matrix.report(root,{'status':'completed','cases':[], 'steady_seconds':90,
                      'warmup_seconds':20,'baseline_seconds':5,'post_leave_seconds':10})
   html=(root/'report.html').read_text()
   self.assertIn('空闲基线5秒、预热20秒、稳态90秒',html)
   self.assertIn('最多10秒',html)

class AudioBatchLifecycleTests(unittest.TestCase):
 def run_batch(self, root, outcomes=None, resume=False, image_id='image-v1'):
  import contextlib
  import io
  import subprocess
  from unittest.mock import patch
  output=root/'batch';base=root/'base.json';source=root/'policy.ts'
  if not source.exists():source.write_text('audio policy v1')
  if not base.exists():base.write_text(json.dumps(['python','scripts/rtc-simulate.py','--sfu-image','test-sfu','--browser-executable','chrome']))
  launched=[];children=[];responses=iter(outcomes or [])
  class Child:
   def __init__(self,command,**kwargs):
    launched.append(command);children.append(self)
    self.response=next(responses,0);self.stopped=False;self.killed=False
   def wait(self,**kwargs):
    if not self.stopped and isinstance(self.response,BaseException):raise self.response
    return 0 if self.stopped else self.response
   def poll(self):return 0 if self.stopped else None
   def send_signal(self,sig):self.stopped=True
   def kill(self):self.stopped=True;self.killed=True
  def inspect(command,**kwargs):
   return 'Chrome test' if command[-1]=='--version' else json.dumps([{'Id':image_id}]).encode()
  def save_report(path,plan):matrix.write(path/'matrix.json',plan)
  argv=['--base-command',str(base),'--output',str(output)]+(['--resume'] if resume else [])
  with contextlib.ExitStack() as stack:
   stack.enter_context(patch.object(matrix,'ROOT',root))
   stack.enter_context(patch.object(matrix,'source_files',return_value=[source]))
   stack.enter_context(patch.object(matrix.subprocess,'Popen',Child))
   stack.enter_context(patch.object(matrix.subprocess,'check_output',side_effect=inspect))
   stack.enter_context(patch.object(matrix.shutil,'disk_usage',return_value=type('Disk',(),{'free':20*1024**3})()))
   stack.enter_context(patch.object(matrix,'report',side_effect=save_report))
   stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
   stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
   code=matrix.main(argv)
  return code,launched,children

 def test_calibration_failure_blocks_batch_with_nonzero_result(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=Path(tmp);code,commands,_=self.run_batch(root,[7])
   self.assertEqual(code,1);self.assertEqual(len(commands),1)
   plan=json.loads((root/'batch/matrix.json').read_text())
   self.assertEqual(plan['status'],'blocked');self.assertEqual(plan['cases'][0]['exit_code'],7)

 def test_later_failed_case_still_makes_completed_batch_fail(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=Path(tmp);code,commands,_=self.run_batch(root,[0,3])
   self.assertEqual(code,1);self.assertEqual(len(commands),11)
   plan=json.loads((root/'batch/matrix.json').read_text())
   self.assertEqual(plan['status'],'completed');self.assertEqual(plan['cases'][1]['status'],'failed')

 def test_timeout_and_interrupt_cleanup_child_and_return_failure(self):
  import subprocess
  for error,expected,state in [(subprocess.TimeoutExpired('fixture',900),1,'failed'),(KeyboardInterrupt(),130,'interrupted')]:
   with self.subTest(error=type(error).__name__),tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp);code,_,children=self.run_batch(root,[error])
    self.assertEqual(code,expected);self.assertTrue(children[0].stopped)
    plan=json.loads((root/'batch/matrix.json').read_text())
    self.assertEqual(plan['status'],'blocked');self.assertEqual(plan['cases'][0]['status'],state)

 def snapshot(self,root):
  return {str(p.relative_to(root/'batch')):p.read_bytes() for p in (root/'batch').rglob('*') if p.is_file()}

 def test_incompatible_resume_preserves_original_batch(self):
  for change in ['source','command','image','missing-freeze']:
   with self.subTest(change=change),tempfile.TemporaryDirectory() as tmp:
    root=Path(tmp);self.assertEqual(self.run_batch(root)[0],0)
    if change=='source':(root/'policy.ts').write_text('audio policy v2')
    if change=='command':
     base=root/'base.json';command=json.loads(base.read_text());command.extend(['--robot-audio-subscriptions','all']);base.write_text(json.dumps(command))
    if change=='missing-freeze':(root/'batch/freeze.json').unlink()
    saved=self.snapshot(root)
    with self.assertRaises(SystemExit) as caught:self.run_batch(root,resume=True,image_id='image-v2' if change=='image' else 'image-v1')
    self.assertEqual(caught.exception.code,2);self.assertEqual(self.snapshot(root),saved)

 def test_matching_resume_only_runs_pending_and_keeps_freeze(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=Path(tmp);self.run_batch(root)
   output=root/'batch';plan=json.loads((output/'matrix.json').read_text())
   plan['status']='blocked';plan['cases'][-1]['status']='pending';plan['cases'][-1].pop('exit_code')
   matrix.write(output/'matrix.json',plan)
   saved={name:(output/name).read_bytes() for name in ['command.json','freeze.json','environment.json','source-snapshot.zip']}
   first=plan['cases'][0].copy()
   code,commands,_=self.run_batch(root,resume=True)
   self.assertEqual(code,0);self.assertEqual(len(commands),1)
   self.assertEqual(json.loads((output/'matrix.json').read_text())['cases'][0],first)
   self.assertEqual({name:(output/name).read_bytes() for name in saved},saved)
   self.assertNotIn('protocol_changes',json.loads((output/'matrix.json').read_text()))

 def test_existing_output_cannot_be_overwritten_without_resume(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=Path(tmp);self.run_batch(root);saved=self.snapshot(root)
   with self.assertRaises(SystemExit):self.run_batch(root)
   self.assertEqual(self.snapshot(root),saved)

 def test_environment_fingerprints_executable_and_media(self):
  from unittest.mock import patch
  with tempfile.TemporaryDirectory() as tmp:
   root=Path(tmp);binary=root/'generator';binary.write_bytes(b'v1');audio=root/'voice.ogg';audio.write_bytes(b'audio')
   command=['python','scripts/rtc-simulate.py','--sfu-image','test-sfu','--browser-executable','chrome',
            '--test-binary',str(binary),'--audio-file',str(audio),'--tools-image','custom-tools']
   with patch.object(matrix,'ROOT',root),patch.object(matrix.subprocess,'check_output',side_effect=lambda c,**kw:'Chrome' if c[-1]=='--version' else b'[{"Id":"image"}]'):
    first=matrix.inspect_environment(command);binary.write_bytes(b'v2');second=matrix.inspect_environment(command)
   self.assertNotEqual(first['input_sha256'],second['input_sha256']);self.assertIn('custom-tools',first['images'])

if __name__=='__main__':unittest.main()
