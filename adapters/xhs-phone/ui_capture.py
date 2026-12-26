"""UI-triggered response capture; injection points make offline verification possible.

The caller owns the device lease, foreground/PID verification, app-version
contract, and UI actions. A fresh bounded observer is loaded for each action.
This module never loads an App service invocation agent or fabricates a request.
"""
import copy
import json
import threading
import time
from pathlib import Path
from response_evidence import request_matches, request_target_matches, classify_transport, bridge_result, private_media
from runtime_redaction import clean

class CaptureError(RuntimeError):
    def __init__(self, code, diagnostics=None):
        super().__init__(code)
        self.diagnostics = diagnostics

def semantic_request(request, operation):
    """Normalize observed App sort encoding only for semantic validation.

    Keep the original request in evidence. The latest shortcut (filter_hot)
    is not the chronological sort (sort_type=time_descending).
    """
    if operation != 'search':
        return request
    result = copy.deepcopy(request)
    query = {q['name']: q['value'] for q in request.get('query', [])}
    direct = query.get('sort') or 'general'
    try:
        filters = json.loads(query.get('filters') or '[]')
        if not isinstance(filters, list) or any(not isinstance(f,dict) for f in filters):
            raise ValueError('Invalid filter list')
        sorts = [f['tags'] for f in filters if isinstance(f, dict) and f.get('type') == 'sort_type']
        if len(sorts) > 1 or (sorts and (not isinstance(sorts[0], list) or len(sorts[0]) != 1)):
            raise ValueError('Ambiguous sort')
        effective = sorts[0][0] if sorts else direct
        remaining = [f for f in filters if f.get('type')!='sort_type' and f.get('tags') not in ([], ['不限']) and not (f.get('type')=='filter_hot' and f.get('tags')==['综合'])]
        remaining.sort(key=lambda f:f.get('type',''))
        if query.get('sort') and sorts and direct != effective:
            raise ValueError('Conflicting sort')
    except (ValueError, TypeError, KeyError):
        effective = '__invalid_sort__'
        remaining = [{'type':'__invalid_filters__'}]
    result['query'] = [q for q in result.get('query', []) if q['name'] not in {'sort','filters'}] + [{'name':'sort','value':effective}, {'name':'filters','value':json.dumps(remaining,ensure_ascii=False,separators=(',',':'))}]
    return result

def is_nps_questionnaire(row):
    """The App inserts NPS survey cards into its native comments array."""
    if row.get('show_type') != 'nps' or any(key in row for key in ('note_id','content','text','user','user_info','author')):
        return False
    dsl = row.get('dsl_info')
    if not isinstance(dsl,dict) or not isinstance(dsl.get('content'),str):
        return False
    try:
        content = json.loads(dsl['content'])
    except (ValueError,TypeError):
        return False
    return isinstance(content,dict) and isinstance(content.get('questionnaire_id'),str) and bool(content['questionnaire_id']) and isinstance(content.get('questions'),list)

def verify_payload(operation, values, wire, contract, *, verified_identity=None):
    """Retain native HTTP/business success and entity validation."""
    body = wire.get('body')
    http_status = wire.get('status')
    biz_code = body.get('code') if isinstance(body, dict) else None
    body_msg = ' '.join(str(body.get(k) or '') for k in ('msg', 'message', 'error', 'detail')) if isinstance(body, dict) else ''
    body_msg_low = body_msg.lower()
    is_account_restricted = (
        http_status == 461
        or biz_code == 300011
        or '安全限制' in body_msg
        or '切换账号' in body_msg
        or 'account abnormal' in body_msg_low
        or 'security restriction' in body_msg_low
        or 'switch account' in body_msg_low
    )
    if is_account_restricted or http_status in {401, 403, 471}:
        diag = {}
        if isinstance(http_status, int) and not isinstance(http_status, bool):
            diag['http_status'] = http_status
        if isinstance(biz_code, (int, str)) and not isinstance(biz_code, bool):
            diag['biz_code'] = biz_code
        if is_account_restricted:
            code = 'XHS_ACCOUNT_RESTRICTED'
        elif http_status == 401:
            code = 'LOGIN_REQUIRED'
        else:
            code = 'LOGIN_OR_VERIFICATION_REQUIRED'
        err = CaptureError(code, diag or None)
        err.http_status = diag.get('http_status')
        err.biz_code = diag.get('biz_code')
        raise err
    if not isinstance(body, dict) or wire.get('status') != 200 or body.get(contract.get('success_code_key','code')) != 0 or body.get('success') is not True:
        raise CaptureError('NATIVE_API_BUSINESS_FAILURE')
    if wire.get('at_peek_limit'):
        raise CaptureError('CAPTURE_BODY_LIMIT')
    payload = body.get('data')
    if operation in {'image_detail', 'video_detail'}:
        if not isinstance(payload, list):
            raise CaptureError('NATIVE_DETAIL_SHAPE_MISMATCH')
        notes = [n for n in payload if isinstance(n,dict)] if operation=='video_detail' else [n for g in payload if isinstance(g,dict) for n in g.get('note_list',[]) if isinstance(n,dict)]
        if not any(n.get('id') == values.get('note_id') for n in notes):
            raise CaptureError('NATIVE_DETAIL_IDENTITY_MISMATCH')
    elif operation == 'comments':
        if not isinstance(payload,dict) or not isinstance(payload.get('comments'),list):
            raise CaptureError('NATIVE_COMMENT_SHAPE_MISMATCH')
        comments, non_comment_rows = [], []
        for index,parent in enumerate(payload['comments']):
            rows = [(parent,['data','comments',index])] + [(row,['data','comments',index,'sub_comments',child]) for child,row in enumerate(parent.get('sub_comments',[]))]
            for row,path in rows:
                if is_nps_questionnaire(row):
                    non_comment_rows.append({'path':path,'kind':'nps_questionnaire'})
                else:
                    comments.append(row)
        if any(n.get('note_id') != values.get('note_id') for n in comments):
            raise CaptureError('NATIVE_COMMENT_IDENTITY_MISMATCH', {'comment_identity':{
                'total':len(comments),'missing':sum(not n.get('note_id') for n in comments),
                'different':sum(bool(n.get('note_id')) and n.get('note_id')!=values.get('note_id') for n in comments)}})
        if verified_identity is not None:
            verified_identity['non_comment_rows'] = non_comment_rows
    elif operation == 'user_info':
        if not isinstance(payload,dict) or payload.get('userid') != values.get('query',{}).get('user_id'):
            raise CaptureError('NATIVE_USER_IDENTITY_MISMATCH')
    elif operation == 'user_posted':
        if not isinstance(payload,dict) or not isinstance(payload.get('notes'),list) or any(n.get('user',{}).get('userid') != values.get('user_id') for n in payload['notes']):
            raise CaptureError('NATIVE_POSTED_IDENTITY_MISMATCH')
    elif operation == 'topic_feed':
        if not isinstance(payload,dict) or not isinstance(payload.get('notes'),list):
            raise CaptureError('NATIVE_TOPIC_SHAPE_MISMATCH')
    return body

def posted_page_groups(first_body, pages, first_cursor=None):
    """Partition observed pages without treating replay/gaps as cursor progress."""
    remaining=list(pages);following=[];previous=first_body
    visited={str(first_cursor)} if first_cursor is not None else set()
    while True:
        data=previous.get('data') or {};notes=data.get('notes') or []
        cursor=data.get('cursor') or data.get('start') or (notes[-1].get('cursor') if notes else None)
        if not cursor or str(cursor) in visited or data.get('has_more') is False:break
        visited.add(str(cursor))
        next_page=next((page for page in remaining if
            {q['name']:q['value'] for q in page.get('request',{}).get('query',[])}.get('cursor')==str(cursor)),None)
        if next_page is None:break
        next_data=next_page['response'].get('data') or {};next_notes=next_data.get('notes') or []
        next_cursor=next_data.get('cursor') or next_data.get('start') or (next_notes[-1].get('cursor') if next_notes else None)
        if next_cursor and str(next_cursor) in visited:break
        remaining.remove(next_page);following.append(next_page);previous=next_page['response']
    return following,remaining

class UiResponseCapture:
    def __init__(self, session, *, script_path=None, clock_ms=None, monotonic=time.monotonic):
        self.session = session
        self.script_path = Path(script_path or Path(__file__).with_name('observe-note-http.js'))
        self.clock_ms = clock_ms or (lambda: time.time()*1000)
        self.monotonic = monotonic

    def read(self, operation, contract, values, trigger, *, timeout=30, guard=lambda: None, valid_note_url=lambda u,n: False, related_contracts=None, notify_response=None, private_media_enabled=False):
        if not 0 < timeout <= 300:
            raise ValueError('Invalid capture timeout')
        ready, changed = threading.Event(), threading.Event()
        responses, cronet, errors, event_counts = [], [], [], {}
        rejected_comments, comment_error = set(), None
        clock_offset = [0]
        action_start = [None]
        notified = [False]
        script = self.session.create_script(self.script_path.read_text('utf-8'))
        def receive(message, unused):
            payload = clean(message).get('payload',{})
            if isinstance(payload.get('at'), (int,float)):
                payload['device_at_ms'] = payload['at']
                payload['at'] += clock_offset[0]
            transport = payload.get('transport')
            if isinstance(transport,dict):
                for key in ('sent_at_ms','received_at_ms'):
                    if isinstance(transport.get(key),(int,float)):
                        transport[key] += clock_offset[0]
            event = payload.get('event', 'unknown')
            event_counts[event] = event_counts.get(event, 0)+1
            if message.get('type') == 'error':
                errors.append('CAPTURE_OBSERVER_FAILED'); ready.set()
            if payload.get('event') == 'observer_ready':
                ready.set()
            if payload.get('event') == 'response_json':
                responses.append(payload)
                if notify_response and action_start[0] is not None and not notified[0] and payload.get('at',-1) >= action_start[0]:
                    if matched_contract(payload) is not None:
                        notified[0] = True
                        notify_response()
            if payload.get('event') == 'cronet_response_started':
                cronet.append(payload)
            changed.set()
        script.on('message', receive)
        try:
            guard();script.load()
            deadline = self.monotonic()+timeout
            while not ready.is_set():
                guard()
                if self.monotonic() >= deadline:
                    raise CaptureError('CAPTURE_OBSERVER_TIMEOUT')
                ready.wait(min(0.1,max(0,deadline-self.monotonic())))
            if errors:
                raise CaptureError(errors[0])
            script.exports_sync.allowpath(contract['path'])
            if private_media_enabled:
                script.exports_sync.allowmedia()
            for extra in (related_contracts or {}).values():
                script.exports_sync.allowpath(extra['path'])
            if operation in {'image_detail','video_detail'}:
                share_paths=[contract['path']]+[c['path'] for name,c in (related_contracts or {}).items() if name in {'image_detail','video_detail'}]
                script.exports_sync.allowshare(values['note_id'],share_paths if len(share_paths)>1 else share_paths[0])
            # Defaults inferred for direct API invocations are not UI controls.
            # Match only explicitly requested/validated fields; caller must first
            # confirm supported parameter translations, never silently drop them.
            matching_contract = copy.deepcopy(contract)
            matching_contract['parameters'] = [p for p in contract['parameters'] if p['name'] in values]
            matching_contracts={operation:matching_contract}
            if operation in {'image_detail','video_detail'}:
                for name,c in (related_contracts or {}).items():
                    if name in {'image_detail','video_detail'}:
                        alternate=copy.deepcopy(c)
                        alternate['parameters']=[p for p in c['parameters'] if p['name'] in values]
                        matching_contracts[name]=alternate
            def matched_contract(wire):
                return next(((name,c) for name,c in matching_contracts.items() if request_matches({**wire,'request':semantic_request(wire.get('request',{}),name)},c,values)),None)

            # Phone clocks are not necessarily host-synchronised. Compare action
            # boundaries in host time, while retaining the original device time.
            try:
                device_clock = getattr(script.exports_sync,'observerclock',None)
                if device_clock is None:
                    raise AttributeError('fixture has no device clock')
                before = self.clock_ms()
                device_now = device_clock()
                after = self.clock_ms()
                if isinstance(device_now, (int,float)):
                    clock_offset[0] = (before+after)/2-device_now
            except AttributeError:
                pass # Offline fixture scripts do not provide a device clock.
            # Drop every pre-action observation, including events received before
            # the clock calibration (a device clock ahead must not admit them).
            responses.clear();cronet.clear()
            start = self.clock_ms();action_start[0] = start
            def response_shape(value, depth=0):
                if isinstance(value,dict):
                    result={'kind':'object','keys':list(value)[:40]}
                    if depth<3:result['children']={k:response_shape(v,depth+1) for k,v in value.items() if k in {'data','note_list','notes','items','note','note_card','id','note_id','noteId'}}
                    return result
                if isinstance(value,list):return {'kind':'array','size':len(value),'sample':[response_shape(v,depth+1) for v in value[:2]]} if depth<4 else {'kind':'array','size':len(value)}
                return {'kind':type(value).__name__}
            def target_id_paths(value, path='', depth=0):
                if depth>8:return []
                if isinstance(value,dict):return [p for k,v in list(value.items())[:100] for p in target_id_paths(v,path+'/'+str(k),depth+1)][:20]
                if isinstance(value,list):return [p for i,v in enumerate(value[:100]) for p in target_id_paths(v,path+'/'+str(i),depth+1)][:20]
                return [path] if values.get('note_id') and value==values['note_id'] else []
            def diagnostics():
                broad_values = copy.deepcopy(values)
                for key in ('cursor','start','page','page_context','search_id','search_session_id'):
                    broad_values.pop(key,None)
                    if isinstance(broad_values.get('query'),dict):broad_values['query'].pop(key,None)
                broad_contract = copy.deepcopy(matching_contract)
                broad_contract['parameters'] = [p for p in broad_contract['parameters'] if p['name'] in broad_values]
                return {'expected_path':matching_contract['path'],'expected_method':matching_contract['http_method'],'events':event_counts,'observed_requests':[
                    {'path':r.get('request',{}).get('path'),'host':r.get('request',{}).get('host'),'method':r.get('request',{}).get('method'),'status':r.get('status'),
                     'response_shape':response_shape(r['body']) if isinstance(r.get('body'),dict) else None,
                     'target_id_paths':target_id_paths(r.get('body')),
                     'query_names':[q.get('name') for q in r.get('request',{}).get('query',[])],
                     'note_id_query_matches':bool(values.get('note_id')) and any(q.get('name')=='note_id' and q.get('value')==values['note_id'] for q in r.get('request',{}).get('query',[])),
                     'response_note_identity_matches':bool(values.get('note_id')) and any(n.get('id')==values['note_id'] for g in ((r.get('body') or {}).get('data') or []) if isinstance(g,dict) for n in ([g] if g.get('id') else g.get('note_list',[])) if isinstance(n,dict)),
                     'requested_page_match':matched_contract(r) is not None,
                     'target_match_without_pagination':request_matches({**r,'request':semantic_request(r.get('request',{}),operation)},broad_contract,broad_values)}
                    for r in (responses+cronet)[:20]]}
            guard()
            try:trigger()
            except CaptureError as error:
                error.diagnostics=diagnostics()
                raise
            while True:
                guard()
                if errors:
                    raise CaptureError(errors[0])
                now = self.clock_ms()
                matching = [r for r in responses if id(r) not in rejected_comments and isinstance(r.get('at'),(int,float)) and start <= r['at'] <= now and matched_contract(r) is not None]
                if matching:
                    wire = matching[0]
                    response_operation,response_contract=matched_contract(wire)
                    verified_identity = {}
                    try:
                        body = verify_payload(response_operation,values,wire,response_contract,verified_identity=verified_identity)
                    except CaptureError as error:
                        if response_operation != 'comments' or str(error) != 'NATIVE_COMMENT_IDENTITY_MISMATCH':
                            raise
                        # A matching request alone does not validate the body.
                        # Reject this candidate and wait for a valid response.
                        rejected_comments.add(id(wire)); comment_error = error
                        continue
                    lower = [e for e in cronet if request_target_matches(semantic_request(e.get('request',{}),response_operation),response_contract,values)]
                    evidence = classify_transport(wire,start,now,lower)
                    result = {'operation':operation,'response_operation':response_operation,'note_id':values.get('note_id'),'input':clean(values),
                              'response':body,'request':wire['request'],'status':wire['status'],
                              'captured_at_ms':wire['at'],'device_captured_at_ms':wire.get('device_at_ms'),'observer_clock_offset_ms':clock_offset[0],'at_peek_limit':wire.get('at_peek_limit',False),
                              'transport_evidence':evidence,'trigger':'ui',
                              'action_started_at_ms':start,'action_finished_at_ms':now}
                    if verified_identity:
                        result['verified_identity'] = verified_identity
                    if response_operation == 'comments':
                        result['ignored_comment_payloads'] = len(rejected_comments)
                    if private_media_enabled:
                        result['private_media']=private_media(result,script.exports_sync.takemedia(wire.get('observation_id')))
                    if operation=='search':
                        result['effective_sort']=next(q['value'] for q in semantic_request(wire['request'],operation)['query'] if q['name']=='sort')
                    if operation in {'image_detail','video_detail'}:
                        try:
                            link=script.exports_sync.takeshare(wire.get('observation_id'))
                        except Exception:
                            link=None
                        result=bridge_result(result,link,valid_note_url)
                    # App prefetch can load another page during one gesture.
                    # Preserve every matching target page observed by this action;
                    # no later cursor may silently hide an already loaded page.
                    if operation in {'search','user_posted','comments','topic_feed'}:
                        broad_values = copy.deepcopy(values)
                        for key in ('cursor','start','page','page_context','search_id','search_session_id'):
                            broad_values.pop(key,None)
                            if isinstance(broad_values.get('query'),dict):
                                broad_values['query'].pop(key,None)
                        broad_contract = copy.deepcopy(matching_contract)
                        broad_contract['parameters'] = [p for p in broad_contract['parameters'] if p['name'] in broad_values]
                        extras = []; related_errors=[]
                        for extra in responses:
                            if extra is wire or id(extra) in rejected_comments or not isinstance(extra.get('at'),(int,float)) or not start <= extra['at'] <= now:
                                continue
                            if not request_matches({**extra,'request':semantic_request(extra.get('request',{}),operation)},broad_contract,broad_values):
                                continue
                            try:
                                extra_identity = {}
                                extra_body=verify_payload(operation,broad_values,extra,contract,verified_identity=extra_identity)
                            except CaptureError as error:
                                if operation == 'comments' and str(error) == 'NATIVE_COMMENT_IDENTITY_MISMATCH':
                                    rejected_comments.add(id(extra));continue
                                related_errors.append(str(error));continue
                            extra_query=sorted((q['name'],q['value']) for q in extra.get('request',{}).get('query',[]))
                            extra_lower=[e for e in cronet if e.get('request',{}).get('path')==extra['request']['path'] and sorted((q['name'],q['value']) for q in e.get('request',{}).get('query',[]))==extra_query]
                            extras.append({'operation':operation,'input':clean(broad_values),'response':extra_body,'request':extra['request'],'status':extra['status'],'captured_at_ms':extra['at'],'device_captured_at_ms':extra.get('device_at_ms'),'observer_clock_offset_ms':clock_offset[0],'transport_evidence':classify_transport(extra,start,now,extra_lower),'trigger':'ui'})
                            if extra_identity:
                                extras[-1]['verified_identity'] = extra_identity
                            if private_media_enabled:
                                extras[-1]['private_media']=private_media(extras[-1],script.exports_sync.takemedia(extra.get('observation_id')))
                        if operation=='user_posted':
                            extras,replayed=posted_page_groups(body,extras,values.get('cursor'))
                            if replayed:result['replayed_pages']=replayed
                        if extras:result['related_pages']=extras
                        if related_errors:result['related_errors']=related_errors
                    # A profile navigation emits header and first notes in the
                    # same UI action. Preserve both rather than reopening the
                    # cached page and accidentally accepting its last cursor.
                    if operation == 'user_info' and related_contracts:
                        related_contract = copy.deepcopy(related_contracts.get('user_posted'))
                        if related_contract:
                            related_values = {'user_id': values.get('query', {}).get('user_id'), 'cursor': ''}
                            related_contract['parameters'] = [p for p in related_contract['parameters'] if p['name'] in related_values]
                            related_deadline = min(deadline, self.monotonic()+2)
                            while True:
                                guard()
                                candidates = [r for r in responses if isinstance(r.get('at'), (int,float)) and start <= r['at'] <= self.clock_ms() and request_matches(r, related_contract, related_values)]
                                if candidates:
                                    extra = candidates[0]
                                    extra_body = verify_payload('user_posted', related_values, extra, related_contract)
                                    extra_lower = [e for e in cronet if request_target_matches(e.get('request', {}), related_contract, related_values)]
                                    first = {'operation':'user_posted','input':related_values,'response':extra_body,'request':extra['request'],'status':extra['status'],'captured_at_ms':extra['at'],'transport_evidence':classify_transport(extra,start,self.clock_ms(),extra_lower),'trigger':'ui'}
                                    # Preserve all verified same-user observations, but only
                                    # contiguous successor cursors may advance pagination.
                                    broad_values={'user_id':related_values['user_id']}
                                    broad_contract=copy.deepcopy(related_contract)
                                    broad_contract['parameters']=[p for p in broad_contract['parameters'] if p['name']=='user_id']
                                    observed=[]
                                    for page in responses:
                                        if page is extra or not isinstance(page.get('at'),(int,float)) or not start<=page['at']<=self.clock_ms():continue
                                        if not request_matches(page,broad_contract,broad_values):continue
                                        try:page_body=verify_payload('user_posted',broad_values,page,related_contract)
                                        except CaptureError as error:
                                            first.setdefault('related_errors',[]).append(str(error));continue
                                        page_values={**broad_values,'cursor':{q['name']:q['value'] for q in page['request'].get('query',[])}.get('cursor')}
                                        lower=[e for e in cronet if request_target_matches(e.get('request',{}),related_contract,page_values)]
                                        observed.append({'operation':'user_posted','input':page_values,'response':page_body,'request':page['request'],
                                            'status':page['status'],'captured_at_ms':page['at'],
                                            'transport_evidence':classify_transport(page,start,self.clock_ms(),lower),'trigger':'ui'})
                                    pages,replayed=posted_page_groups(extra_body,observed,'')
                                    if pages:first['related_pages']=pages
                                    if replayed:first['replayed_pages']=replayed
                                    result['related']={'user_posted':first}
                                    break
                                if self.monotonic() >= related_deadline:
                                    break
                                changed.wait(min(.1, related_deadline-self.monotonic()));changed.clear()
                    if operation in {'image_detail','video_detail'} and (related_contracts or {}).get('comments'):
                        # The first comment page can arrive while the note opens.
                        # Match it to this exact card before the observer detaches.
                        comment_contract = copy.deepcopy(related_contracts['comments'])
                        comment_contract['parameters'] = [p for p in comment_contract['parameters'] if p['name'] == 'note_id']
                        comment_values = {'note_id':values['note_id']}
                        comment_deadline = min(deadline, self.monotonic()+2)
                        while True:
                            guard()
                            seen_until = self.clock_ms()
                            candidates = [r for r in responses if id(r) not in rejected_comments and isinstance(r.get('at'),(int,float))
                                          and start <= r['at'] <= seen_until and request_matches(r,comment_contract,comment_values)
                                          and not any(q.get('name')=='start' and q.get('value') for q in r['request'].get('query',[]))]
                            for page in candidates:
                                identity = {}
                                try:
                                    comment_body = verify_payload('comments',comment_values,page,comment_contract,verified_identity=identity)
                                except CaptureError as error:
                                    if str(error) in {'LOGIN_OR_VERIFICATION_REQUIRED', 'XHS_ACCOUNT_RESTRICTED', 'LOGIN_REQUIRED'}:
                                        raise
                                    rejected_comments.add(id(page))
                                    continue
                                lower = [e for e in cronet if e.get('request') == page['request']]
                                result['related'] = {'comments':{
                                    'operation':'comments','input':comment_values,'response':comment_body,'request':page['request'],
                                    'status':page['status'],'captured_at_ms':page['at'],'device_captured_at_ms':page.get('device_at_ms'),
                                    'transport_evidence':classify_transport(page,start,seen_until,lower),'trigger':'ui','verified_identity':identity}}
                                break
                            if 'related' in result or self.monotonic() >= comment_deadline:
                                break
                            changed.wait(max(0,min(.1,comment_deadline-self.monotonic())));changed.clear()
                    if operation == 'comments':
                        result['ignored_comment_payloads'] = len(rejected_comments)
                    return result
                remaining=deadline-self.monotonic()
                if remaining<=0:
                    if comment_error is not None:
                        comment_error.diagnostics = {**diagnostics(), **(comment_error.diagnostics or {})}
                        raise comment_error
                    raise CaptureError('CAPTURE_TIMEOUT', diagnostics())
                changed.wait(min(0.1,remaining));changed.clear()
        finally:
            try:
                script.unload()
            except Exception:
                # The app can terminate after a verified response. Cleanup failure
                # must not discard the response or hide the original error.
                pass
