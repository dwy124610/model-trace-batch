import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createScanner } from '../src/scan.js';
import { createStore } from '../src/store.js';
import { ProbeError } from '../src/gateway.js';

const sol = 'gpt-6.1-sol', luna = 'gpt-6-luna', other = 'gpt-6.2-astra';
const result = (name, accepted = name) => ({ accepted, candidate:name, score:0.99, reason:null });
function setup() {
  let spare = false;
  let time = Date.parse('2026-12-09T09:20:00+08:00'), round = [], failure, denied = false;
  const dir = mkdtempSync(join(tmpdir(),'luna-inspection-'));
  const a = {accountId:'a'.repeat(43),provider:'codex',kind:'account',pin:'codex/a',label:'A',enabled:true,models:['codex/'+sol]};
  const writes = [], samples = [], extra = [];
  let store, scanner;
  const gateway = {canManage:true, accounts:async()=>[{...a}, ...extra, ...(spare ? [{...a,accountId:'z'.repeat(43),pin:'codex/z',enabled:true,models:[]}] : [])], async probe(target,question) {
    samples.push(target.enabled);
    if(failure) throw failure instanceof ProbeError ? failure : new ProbeError(failure);
    return Array.from({length:question.expected_count},(_,i)=>i%355+1).join(',');
  },async update(account,on) {
    writes.push(on);
    if(denied) throw new ProbeError('request_rejected',400);
    a.enabled=on; return on;
  }};
  function open() {
    store=createStore(join(dir,'history.sqlite')); store.set('fixedSol',true);
    scanner=createScanner({store,gateway,now:()=>time,sleep:async(ms)=>{time+=ms},scorer:()=>round.shift() ?? result(sol)});
  }
  open();
  const event=(id)=>({id:id.repeat(43),accountPin:'m'.repeat(43),model:'codex/some-business-model',nativePin:a.pin,
    at:new Date(time).toISOString(),statusCode:529});
  const post=(...events)=>scanner.dispatch({op:'guardIncidents',events});
  return {a,gateway,samples,writes,extra,event,post, get store(){return store},get scanner(){return scanner},
    boot:()=>{store.close();open()}, enable:()=>scanner.dispatch({op:'guardConfig',enabled:true},undefined,true),
    confirm: async () => {
      const cases = (await post()).history;
      return scanner.dispatch({ op: 'guardStop', caseId: cases.at(-1)?.id }, undefined, true);
    },
    next:async()=>{scanner.tick();await scanner.idle()}, advance:ms=>{time+=ms}, scores:(...ev)=>{round=ev},
    failure:v=>{failure=v}, deny:v=>{denied=v;spare=!v}, close:()=>{store.close();rmSync(dir,{recursive:true,force:true})}};
}

test('a disabled-only batch persists its results and restores only the guard-owned account', async () => {
  const c = setup();
  try {
    await c.enable();
    await c.post(c.event('a'));
    c.scores(result(luna), result(luna));
    await c.next();
    expect(c.writes).toEqual([]);
    expect(await c.confirm()).toEqual({ stopped: true });
    const extra = (id, enabled, overrides) => ({ ...c.a, accountId:id.repeat(43), pin:'codex/'+id, enabled, ...overrides });
    c.extra.push(extra('b', false), extra('c', true), extra('d', false, { models:['codex/'+luna] }), extra('e', false, { kind:'key' }));
    await expect(c.scanner.dispatch({ op:'start', mode:'disabled' }, 'codex')).rejects.toMatchObject({ code:'forbidden' });
    const {runId} = await c.scanner.dispatch({ op:'start', mode:'disabled' });
    await c.scanner.idle();
    c.boot();
    expect(c.writes).toEqual([false, true]);
    expect(c.extra[0].enabled).toBe(false);
    expect(c.samples.slice(-6)).toEqual(Array(6).fill(false));
    expect(await c.scanner.dispatch({ op:'details', runId })).toMatchObject({
      run:{mode:'disabled', origin:'manual', total:3, counts:{match:2, unsupported:1}},
      rows:[{status:'match', recovery:'restored'}, {status:'match', recovery:null}, {status:'unsupported', recovery:null}],
    });
    expect((await c.post()).history[0].stage).toBe('restored');
  } finally { c.close(); }
});

test('recheck reports an unconfirmed restore and leaves a paused guard stopped', async () => {
  const c = setup();
  try {
    await c.enable();
    await c.post(c.event('a'));
    c.scores(result(luna), result(luna));
    await c.next();
    await c.confirm();
    const recheck = async () => {
      const {runId} = await c.scanner.dispatch({ op:'start', mode:'disabled' });
      await c.scanner.idle();
      return (await c.scanner.dispatch({ op:'details', runId })).rows[0];
    };
    await c.scanner.dispatch({ op:'guardConfig', enabled:false }, undefined, true);
    expect(await recheck()).toMatchObject({status:'match', recovery:null});
    expect(c.writes).toEqual([false]);
    await c.enable();
    c.deny(true);
    expect(await recheck()).toMatchObject({status:'match', recovery:'restore_unconfirmed'});
    expect(c.writes).toEqual([false, true]);
    expect(c.a.enabled).toBe(false);
    expect((await c.post()).history[0].stage).toBe('off');
  } finally { c.close(); }
});

test.each([
  ['request_rejected', 400, 'luna_http_400'],
  ['upstream_error', 503, 'luna_http_503'],
  ['timeout', undefined, 'luna_timeout'],
  ['invalid_response', undefined, 'luna_request_error'],
])('a terminal %s probe is Luna, with stop offered only after attributed evidence and user confirmation', async (code, status, reason) => {
  const c = setup();
  try {
    await c.enable();
    const error = Object.assign(new ProbeError(code, status), {probe:true, attributed:false});
    c.failure(error);
    const {runId} = await c.scanner.dispatch({op:'start'});
    await c.scanner.idle();
    expect((await c.scanner.dispatch({op:'details', runId})).rows[0]).toMatchObject({status:'failed', reason});
    await c.post(c.event('a'));
    await c.next();
    expect(c.writes).toEqual([]);
    expect((await c.post()).history[0]).toMatchObject({stage:'inconclusive', detail:expect.stringContaining('Luna 降智')});
    error.attributed = true;
    await c.post(c.event('b'));
    await c.next();
    expect(c.writes).toEqual([]);
    expect((await c.post()).history.at(-1)).toMatchObject({stage:'pending_off', detail:expect.stringContaining('Luna 降智')});
    await expect(c.scanner.dispatch({op:'guardStop',caseId:(await c.post()).history.at(-1).id})).rejects.toThrow('forbidden');
    expect(await c.confirm()).toEqual({ stopped: true });
    expect(c.writes).toEqual([false]);
  } finally { c.close(); }
});

test('only two trusted Luna rounds quarantine an official login; replay and restart are idempotent; a scheduled credible different model restores it',async()=>{
  const c=setup();try{
    const old=c.event('h');c.advance(10);await c.enable();
    expect((await c.post(old)).history).toHaveLength(0);
    const failed=c.event('a');await c.post(failed,c.event('b'));c.boot();c.scores(result(luna),result('gpt-5.6-luna'));
    await c.next();expect(c.writes).toEqual([]);await c.confirm();expect(c.writes).toEqual([false]);expect(c.samples).toEqual(Array(6).fill(true));
    expect((await c.post(failed)).history).toMatchObject([{stage:'off',detail:expect.stringContaining('99%')}]);
    c.boot();c.advance(60_000);await c.next();expect(c.writes).toEqual([false]);
    await c.scanner.dispatch({op:'schedule',enabled:true});c.advance(4*3600_000);
    await c.next(); // the selected login is inspected without enabling it
    c.scores(result(other),result(other));await c.next();
    expect(c.samples.slice(-6)).toEqual(Array(6).fill(false));expect(c.writes).toEqual([false,true]);
    expect((await c.post()).history[0].stage).toBe('restored');
    await c.next();expect(c.writes).toHaveLength(2);
  } finally {c.close()}
});
test('weak, failed, mixed and manual cases do not change an account; a refused last-seat stop is visible and requires confirmation again',async()=>{
  const c=setup();try{
    await c.enable();
    await expect(c.scanner.dispatch({op:'guardIncidents',events:[]},'codex')).rejects.toThrow('forbidden');
    await expect(c.scanner.dispatch({op:'guardConfig',enabled:false})).rejects.toThrow('forbidden');
    await c.post(c.event('a'));c.scores(result(luna,null));await c.next();
    c.advance(1000);await c.post(c.event('b'));c.failure('rate_limited');await c.next();c.failure(null);
    c.advance(1000);await c.post(c.event('c'));c.scores(result(luna),result(other));await c.next();
    expect(c.writes).toHaveLength(0);
    c.advance(1000);await c.post(c.event('d'));c.a.enabled=false;await c.next();c.a.enabled=true;
    expect((await c.post()).history.at(-1).stage).toBe('released');expect(c.writes).toHaveLength(0);
    c.advance(1000);await c.post(c.event('e'));c.deny(true);c.scores(result(luna),result(luna));await c.next();
    expect(c.a.enabled).toBe(true);expect((await c.post()).history.at(-1).stage).toBe('pending_off');
    expect(await c.confirm()).toEqual({ stopped: false });
    c.deny(false);c.advance(61_000);await c.next();expect(c.a.enabled).toBe(true);
    expect(await c.confirm()).toEqual({ stopped: true });
    expect((await c.post()).history.at(-1).stage).toBe('off');
  } finally {c.close()}
});

test('a refused stop cannot take ownership of a later manual stop across restarts or scheduled checks', async () => {
  const c = setup();
  try {
    await c.enable();
    await c.post(c.event('a'));
    c.scores(result(luna), result(luna));
    c.deny(true);
    await c.next();
    await c.confirm();
    expect(c.store.guard.open()[0]).toMatchObject({stage:'pending_off', intent:'refused_stop'});
    c.a.enabled = false;
    c.boot();
    await c.scanner.dispatch({op:'schedule', enabled:true});
    c.advance(4 * 3600_000);
    await c.next();
    await c.next();
    expect((await c.post()).history[0].stage).toBe('released');
    expect(c.writes).toEqual([false]);
    expect(c.a.enabled).toBe(false);
  } finally { c.close(); }
});

test('turning the guard off freezes a confirmed stop until a new scheduled fingerprint verifies recovery', async () => {
  const c = setup();
  try {
    await c.enable();
    await c.post(c.event('a'));
    c.scores(result(luna), result(luna));
    await c.next();
    await c.confirm();
    await c.scanner.dispatch({op:'guardConfig', enabled:false}, undefined, true);
    await c.scanner.dispatch({op:'schedule', enabled:true});
    c.advance(4 * 3600_000);
    c.boot();
    await c.next();
    await c.next();
    expect(c.writes).toEqual([false]);
    await c.enable();
    c.scores(result(sol));
    await c.next();
    expect(c.writes).toEqual([false, true]);
    expect((await c.post()).history[0].stage).toBe('restored');
  } finally { c.close(); }
});

test('disabling the guard during an unavailable catalog read cannot revive the cancelled incident', async () => {
  const c = setup();
  try {
    await c.enable();
    await c.post(c.event('a'));
    const fetch = c.gateway.accounts;
    const read = Promise.withResolvers();
    c.gateway.accounts = () => read.promise;
    c.scanner.tick();
    await c.scanner.dispatch({op:'guardConfig',enabled:false}, undefined, true);
    read.reject(new ProbeError('gateway_unavailable'));
    await c.scanner.idle();
    c.gateway.accounts = fetch;
    c.advance(61_000);
    await c.enable();
    await c.next();
    expect((await c.post()).history[0].stage).toBe('released');
    expect(c.samples).toHaveLength(0);
  } finally { c.close(); }
});

test('taking over an automatically disabled login manually preserves the manual block and its restore control', async () => {
  const c = setup();
  try {
    await c.enable();
    await c.post(c.event('a'));
    c.scores(result(luna),result(luna));
    await c.next();
    await c.confirm();
    c.scores(result(luna),result(luna));
    const {runId} = await c.scanner.dispatch({op:'start', accountId:c.a.accountId});
    await c.scanner.idle();
    const {rows} = await c.scanner.dispatch({op:'details',runId});
    await c.scanner.dispatch({op:'apply',runId,rowIds:[rows[0].id]},undefined,true);
    c.boot();
    expect(c.store.blocks('codex')).toMatchObject([{accountId:c.a.accountId}]);
    expect((await c.post()).history[0].stage).toBe('released');
    expect(c.writes).toEqual([false]);
    await c.scanner.dispatch({op:'restore',accountIds:[c.a.accountId]});
    expect(c.writes).toEqual([false,true]);
  } finally { c.close(); }
});
