import sys
import unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'adapters/xhs-phone'))
from observer_host import PersistentScript, PersistentSession, SCRIPT_PATH
from ui_capture import UiResponseCapture
from capture_cli import verify_package, AttachError, error_event

N='b'*24
CONTRACT={'http_method':'GET','path':'/api/sns/v1/note/imagefeed','allowed_hosts':['example.test'],
          'parameters':[{'name':'note_id','type':'java.lang.String'}]}
def wire(at):
    return {'event':'response_json','at':at,'request':{'method':'GET','host':'example.test','path':CONTRACT['path'],'query':[{'name':'note_id','value':N}]},
            'status':200,'body':{'code':0,'success':True,'data':[{'note_list':[{'id':N}]}]},'at_peek_limit':False,'transport':{},'observation_id':'1'}

class LoadedScript:
    """The one real script: loaded once, never unloaded by a capture."""
    def __init__(self):
        self.exports_sync=self;self.resets=0;self.loads=0;self.unloads=0;self.callback=None
    def on(self,signal,callback):self.callback=callback
    def load(self):self.loads+=1
    def unload(self):self.unloads+=1
    def reset(self):
        self.resets+=1;return {'at':1,'cronet':True,'paths':[]}
    def allowpath(self,path):return [path]
    def allowshare(self,note,path):pass
    def takeshare(self,observation):return None
    def emit(self,payload):self.callback({'type':'send','payload':payload},None)

class PersistentObserverTests(unittest.TestCase):
    def setUp(self):
        self.real=LoadedScript();self.source=SCRIPT_PATH.read_text('utf-8')
        self.script=PersistentScript(self.real,self.source)
        self.real.on('message',self.script.dispatch)
        self.session=PersistentSession(self.script)

    def test_sequential_captures_reset_one_loaded_script(self):
        for at in (5,9):
            clock=iter([at-1,at+1]);capture=UiResponseCapture(self.session,clock_ms=lambda:next(clock))
            result=capture.read('image_detail',CONTRACT,{'note_id':N},lambda:self.real.emit(wire(at)))
            self.assertEqual(result['captured_at_ms'],at)
        self.assertEqual((self.real.loads,self.real.unloads,self.real.resets),(0,0,2))

    def test_idle_traffic_is_dropped_between_captures(self):
        self.real.emit(wire(1))
        self.assertIsNone(self.script.handler)

    def test_reuse_reports_both_observer_ready_events(self):
        events=[]
        self.script.on('message',lambda m,d:events.append(m['payload']['event']))
        self.script.load()
        self.assertEqual(events,['observer_ready','cronet_observer_ready'])

    def test_a_different_observer_source_is_refused(self):
        with self.assertRaises(RuntimeError):
            self.session.create_script('Java.perform(function(){})')

class PackageCheckTests(unittest.TestCase):
    """12-05: a just-launched App read no package and failed APP_MAIN_PROCESS_MISMATCH."""
    def check(self,reads,first=None):
        reads=iter(reads);naps=[]
        verify_package(lambda:next(reads),'com.xingin.xhs',first=first,tries=3,sleep=naps.append)
        return naps

    def test_an_app_still_starting_is_asked_again(self):
        self.assertEqual(self.check(['com.xingin.xhs'],first=None),[])
        self.assertEqual(len(self.check([None,'com.xingin.xhs'],first=None)),1)
        self.assertEqual(len(self.check([None,'com.xingin.xhs'],first=None)),1)
        self.assertEqual(self.check([],first='com.xingin.xhs'),[])

    def test_another_package_is_a_mismatch_and_says_so(self):
        with self.assertRaises(AttachError) as caught:
            self.check(['com.other'])
        event=error_event(caught.exception,'attachment')
        self.assertEqual((event['code'],event['diagnostics']['exception_type'],event['diagnostics']['stage']),
                         ('APP_MAIN_PROCESS_MISMATCH','OtherPackage','attachment'))

    def test_no_application_after_the_retries_is_not_ready(self):
        with self.assertRaises(AttachError) as caught:
            self.check([None,None,None,None])
        self.assertEqual(error_event(caught.exception,'attachment')['code'],'APP_NOT_READY')

class InvalidOperationError(Exception):
    """Frida's error for a script or session that has been destroyed."""

class ErrorEventTest(unittest.TestCase):
    # 12-06 11:19: this came back as CAPTURE_FAILED and the Redmi sat out unrepaired.
    def test_a_destroyed_frida_script_is_an_observer_that_ended(self):
        event=error_event(InvalidOperationError('script has been destroyed'),'capture')
        self.assertEqual((event['code'],event['diagnostics']['exception_type'],event['diagnostics']['stage']),
                         ('OBSERVER_DETACHED','InvalidOperationError','capture'))

    def test_an_unnamed_failure_stays_a_capture_failure(self):
        self.assertEqual(error_event(ValueError('boom'),'capture')['code'],'CAPTURE_FAILED')
        self.assertEqual(error_event(RuntimeError('INVALID_CAPTURE_INPUT'),'capture')['code'],'INVALID_CAPTURE_INPUT')

if __name__=='__main__':
    unittest.main()
