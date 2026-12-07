"""Crawler service client for post activities (contract: POST /v1/activities/propose).

Auth and URL come the same way tools/fleetctl.js finds them:
CRAWLER_SERVICE_URL + CRAWLER_SERVICE_TOKEN_FILE from the environment or
~/Development/xhs-analysis/.env.
"""
import json
import os
import re
import urllib.error
import urllib.request
from pathlib import Path


class ServiceError(Exception):
    def __init__(self, code, status=None):
        super().__init__(code)
        self.code, self.status = code, status


def read_env(path):
    env = {}
    try:
        for line in Path(path).read_text(encoding='utf-8').splitlines():
            m = re.match(r'^([A-Z0-9_]+)=(.*)$', line)
            if m:
                env[m.group(1)] = m.group(2).strip().strip('"')
    except OSError:
        pass
    return env


def service_config():
    env = {**read_env(Path.home() / 'Development/xhs-analysis/.env'), **os.environ}
    token_file = (env.get('CRAWLER_SERVICE_TOKEN_FILE') or '').replace('$HOME', str(Path.home()))
    token_file = re.sub(r'^~(?=/)', str(Path.home()), token_file)
    if not env.get('CRAWLER_SERVICE_URL') or not token_file:
        raise ServiceError('SERVICE_NOT_CONFIGURED')
    return env['CRAWLER_SERVICE_URL'].rstrip('/'), Path(token_file).read_text(encoding='utf-8').strip()


class Client:
    def __init__(self, url=None, token=None, timeout=30):
        if url is None:
            url, token = service_config()
        self.url, self.token, self.timeout = url.rstrip('/'), token, timeout

    def call(self, method, route, body=None):
        data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
        req = urllib.request.Request(self.url + route, data=data, method=method,
                                     headers={'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            try:
                v = json.load(e)
            except ValueError:
                v = {}
            err = v.get('error')
            code = (err.get('code') if isinstance(err, dict) else err) or v.get('code') or f'HTTP_{e.code}'
            raise ServiceError(code, e.code) from e
        except (urllib.error.URLError, OSError) as e:
            raise ServiceError(f'UNREACHABLE: {e}') from e

    def propose_post(self, device_id, payload, note=None):
        return self.call('POST', '/v1/activities/propose', {'kind': 'post', 'device_id': device_id,
                                                            'payload': payload, 'note': note})

    def post_activities(self, states=('done', 'rejected', 'expired', 'failed'), limit=200):
        route = f"/v1/activities?state={','.join(states)}&kind=post&limit={limit}"
        return self.call('GET', route).get('activities', [])
