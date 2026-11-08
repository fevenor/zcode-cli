#!/usr/bin/env python3
import os,pty,subprocess,select,time,re,json,fcntl,termios,struct
from pathlib import Path
root=Path(__file__).resolve().parents[2]
master,slave=pty.openpty();fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack('HHHH',32,110,0,0))
env=dict(os.environ,TERM='xterm-256color',ZCLI_CACHE=str(root/'tmp/pty-cache'))
process=subprocess.Popen([str(root/'dist/z-cli'),'-C',str(root)],stdin=slave,stdout=slave,stderr=slave,env=env,start_new_session=True);os.close(slave)
raw=bytearray();phases=[]
def drain(seconds):
 end=time.monotonic()+seconds
 while time.monotonic()<end:
  if select.select([master],[],[],0.05)[0]:
   try: raw.extend(os.read(master,65536))
   except OSError: break
  if len(raw)>2_000_000:del raw[:-1_000_000]
def send(command):
 os.write(master, ('\x1b[200~'+command+'\x1b[201~').encode());drain(.25);os.write(master,b'\r');drain(1.5)
try:
 drain(8);phases.append({'phase':'startup','alive':process.poll() is None})
 send('/help');phases.append({'phase':'help','alive':process.poll() is None})
 send('/model');phases.append({'phase':'model','alive':process.poll() is None});os.write(master,b'\x1b');drain(.3)
 send('/exit');drain(2)
 if process.poll() is None:os.write(master,b'\x03');drain(.2);os.write(master,b'\x03');drain(2)
 if process.poll() is None:process.terminate()
 code=process.wait(timeout=10)
finally:
 if process.poll() is None:process.kill();process.wait()
 os.close(master)
text=re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]','',raw.decode(errors='replace'))
result={'exit':code,'phases':phases,'hasHelp':'/model' in text and '/close' in text,'hasModels':'GLM' in text,'tail':text[-5000:]}
(root/'tmp/validation').mkdir(parents=True,exist_ok=True);(root/'tmp/validation/tui-pty.json').write_text(json.dumps(result,ensure_ascii=False,indent=2))
print(json.dumps({k:v for k,v in result.items() if k!='tail'},ensure_ascii=False))
assert code==0 and all(p['alive'] for p in phases) and result['hasHelp'] and result['hasModels'],result
