'use strict';
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const path = require('node:path');

const fail = (code) => Object.assign(Error(code), { code, scope: 'device' });

function validResult(operation, result) {
  if (!result || typeof result !== 'object' || result.operation !== operation) return false;
  if (operation === 'video_detail') return Boolean(result.data && typeof result.data === 'object');
  return result.status === 200 && Boolean(result.body && typeof result.body === 'object');
}

// One long-lived passive observer process per Bilibili App PID (observer_host.py).
// Hooks stay installed for the process lifetime and reset per action.
class BiliObserverHost {
  constructor({ python, contractPath, spawnProcess = spawn, startTimeoutMs = 20000 } = {}) {
    this.python = python;
    this.contractPath = contractPath;
    this.spawnProcess = spawnProcess;
    this.startTimeoutMs = startTimeoutMs;
    this.child = null;
    this.key = null;
    this.handler = null;
    this.busy = false;
    this.leaving = null;
  }

  alive(endpoint, pid) {
    return Boolean(this.child && !this.child.exited && this.key === `${endpoint}#${pid}`);
  }

  kill() {
    const child = this.child;
    this.child = null;
    this.key = null;
    this.handler = null;
    if (child && !child.exited) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      const gone = (this.leaving = child.closed.finally(() => {
        clearTimeout(timer);
        if (this.leaving === gone) this.leaving = null;
      }));
    }
    return this.leaving || Promise.resolve();
  }

  async close() {
    await this.kill();
  }

  async start(endpoint, pid) {
    await this.kill();
    const child = this.spawnProcess(
      this.python,
      ['-B', path.join(__dirname, 'observer_host.py'), '--contract', this.contractPath, '--endpoint', endpoint, '--pid', String(pid)],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, ENABLE_TIKHUB_NETWORK: '0', ENABLE_LLM_NETWORK: '0' },
      },
    );
    child.exited = false;
    child.closed = new Promise((resolve) => {
      child.once('error', () => {
        child.exited = true;
        resolve();
      });
      child.once('close', () => {
        child.exited = true;
        resolve();
      });
    });
    child.stdin.on('error', () => {});
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    child.stdout.on('data', (data) => {
      buffer += decoder.write(data);
      if (buffer.length > 8 * 1024 * 1024) {
        this.handler?.({ event: '__overflow__' });
        buffer = '';
        return;
      }
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          message = { event: '__invalid__' };
        }
        if (this.child === child) this.handler?.(message);
      }
    });
    child.closed.then(() => {
      if (this.child === child) this.handler?.({ event: '__closed__' });
    });
    this.child = child;
    this.key = `${endpoint}#${pid}`;

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.kill().then(() =>
          reject(Object.assign(fail('CAPTURE_FAILED'), { diagnostics: { exception_type: 'ObserverStartTimeout', stage: 'attachment' } })),
        );
      }, this.startTimeoutMs);
      this.handler = (message) => {
        clearTimeout(timer);
        this.handler = null;
        if (message.event === 'host_ready') return resolve();
        const code = message.event === 'error' && /^[A-Z][A-Z0-9_]{1,100}$/.test(message.code || '') ? message.code : 'CAPTURE_FAILED';
        const failure = fail(code);
        failure.diagnostics = message.diagnostics || { exception_type: 'ObserverStartFailed', stage: 'attachment' };
        this.kill().then(() => reject(failure));
      };
    });
  }

  async capture({ endpoint, pid, operation, values, trigger, guard, signal, timeoutSeconds = 45 }) {
    if (
      typeof guard !== 'function' ||
      typeof trigger !== 'function' ||
      !Number.isInteger(pid) ||
      pid < 1 ||
      !/^127\.0\.0\.1:\d{1,5}$/.test(endpoint) ||
      !Number.isFinite(timeoutSeconds) ||
      timeoutSeconds <= 0 ||
      timeoutSeconds > 300
    ) {
      throw fail('INVALID_CAPTURE_CONFIG');
    }
    let encoded;
    try {
      encoded = JSON.stringify({ operation, values, timeout: timeoutSeconds });
    } catch {
      throw fail('INVALID_CAPTURE_INPUT');
    }
    if (!values || typeof values !== 'object' || Array.isArray(values) || Buffer.byteLength(encoded) > 1024 * 1024) {
      throw fail('INVALID_CAPTURE_INPUT');
    }
    if (this.busy) throw fail('CAPTURE_PROTOCOL_INVALID');
    await guard();
    if (signal?.aborted) throw signal.reason;
    this.busy = true;
    try {
      if (!this.alive(endpoint, pid)) await this.start(endpoint, pid);
      await guard();
      if (signal?.aborted) throw signal.reason;
      const child = this.child;
      let result = null;
      let failure = null;
      let action = null;
      let actionDone = false;
      let responseReady = false;
      let actionFailure = null;
      let finish;
      const finished = new Promise((resolve) => {
        finish = resolve;
      });
      const stop = (reason) => {
        if (!failure) failure = reason;
        this.kill();
        finish();
      };
      const abort = () => stop(signal.reason || fail('STOP_REQUESTED'));
      const timer = setTimeout(() => stop(fail('CAPTURE_TIMEOUT')), timeoutSeconds * 1000 + 15000);
      signal?.addEventListener('abort', abort, { once: true });

      this.handler = (message) => {
        if (failure || result) return;
        if (message.event === 'perform_action') {
          if (action) {
            stop(fail('CAPTURE_PROTOCOL_INVALID'));
            return;
          }
          action = (async () => {
            await guard();
            if (signal?.aborted) throw signal.reason;
            await trigger({
              responseReady: () => responseReady,
              guard: () => {
                if (failure) throw failure;
                if (signal?.aborted) throw signal.reason;
              },
            });
            await guard();
            if (signal?.aborted) throw signal.reason;
            actionDone = true;
            child.stdin.write(JSON.stringify({ action: 'done' }) + '\n');
          })().catch((reason) => {
            if (['PHONE_FIRST_PAGE_UNOBSERVED', 'PHONE_PAGE_RESPONSE_UNOBSERVED'].includes(reason?.code)) {
              actionFailure = reason;
              child.stdin.write(JSON.stringify({ action: 'failed', code: reason.code }) + '\n');
            } else {
              stop(reason);
            }
          });
        } else if (message.event === 'response_ready') {
          if (!action) {
            stop(fail('CAPTURE_PROTOCOL_INVALID'));
            return;
          }
          responseReady = true;
        } else if (message.event === 'result') {
          if (!actionDone || !validResult(operation, message.result)) {
            stop(fail('CAPTURE_PROTOCOL_INVALID'));
            return;
          }
          result = message.result;
          finish();
        } else if (message.event === 'error') {
          const code = /^[A-Z][A-Z0-9_]{1,100}$/.test(message.code || '') ? message.code : 'CAPTURE_FAILED';
          const reported = fail(code);
          if (message.diagnostics) reported.diagnostics = message.diagnostics;
          failure = reported;
          if (message.code === 'OBSERVER_DETACHED' || (action && !actionDone && !actionFailure)) this.kill();
          finish();
        } else if (message.event === '__closed__') {
          stop(Object.assign(fail('CAPTURE_FAILED'), { diagnostics: { exception_type: 'ObserverExited', stage: 'capture' } }));
        } else {
          stop(fail(message.event === '__overflow__' ? 'CAPTURE_OUTPUT_LIMIT' : 'CAPTURE_PROTOCOL_INVALID'));
        }
      };

      try {
        if (signal?.aborted) abort();
        else child.stdin.write(encoded + '\n');
        await finished;
        if (action) await action.catch(() => {});
        if (failure) throw failure;
        if (actionFailure) throw actionFailure;
        if (!result) throw fail('CAPTURE_FAILED');
        return result;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (this.child === child) this.handler = null;
      }
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { BiliObserverHost, validResult };
