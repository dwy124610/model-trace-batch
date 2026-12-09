import { expectedModel, officialGPT } from './probes.js';
import { ProbeError } from './gateway.js';

const openStages = "('queued','checking','pending_off','off')";
const luna = id => typeof id === 'string' && /^gpt-[0-9.]+-luna$/.test(id);
const credible = e => e?.accepted && e.accepted === e.candidate && e.score >= 0.95;
const fingerprint = e => credible(e) ? `${e.accepted} ${Math.round(e.score * 100)}%` : '归属不确定';
const describeLuna = reason => 'Luna 降智 · ' + (reason === 'luna_timeout' ? '挑战达到 120 秒'
  : reason.startsWith('luna_http_') ? 'HTTP ' + reason.slice('luna_http_'.length) : '模型请求报错');
const recovered = ({status, evidence = []}) => ['match','mismatch'].includes(status) && evidence.length > 0 &&
  evidence.every(e => credible(e) && !luna(e.accepted));
const explanation = {
  queued: '已排队', checking: '正在定向检测', clear: '检测未确认 Luna', inconclusive: '未取得可执行的指纹结论',
  pending_off: '建议停用，等待用户确认', off: '已回读确认停用', restored: '已回读确认恢复', released: 'Luna 复核已关闭',
};

export function guardJournal(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS guard_cases (
      id TEXT PRIMARY KEY, pin TEXT NOT NULL, accountPin TEXT NOT NULL, model TEXT NOT NULL, statusCode INTEGER NOT NULL,
      at TEXT NOT NULL, updated INTEGER NOT NULL, stage TEXT NOT NULL, probeModel TEXT, proof TEXT, followup TEXT,
      intent TEXT, stopped INTEGER, lastSlot TEXT, lastTry INTEGER NOT NULL DEFAULT 0, accountId TEXT, label TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS guard_one_active ON guard_cases(pin) WHERE stage IN ${openStages};
    CREATE TABLE IF NOT EXISTS guard_seen (id TEXT PRIMARY KEY, received INTEGER NOT NULL);
  `);
  const open = () => db.query(`SELECT * FROM guard_cases WHERE stage IN ${openStages} ORDER BY lastTry, updated, id`).all();
  return {
    open,
    attempted(id, at) { db.query('UPDATE guard_cases SET lastTry=? WHERE id=?').run(at,id); },
    add: db.transaction((events, since, now) => {
      for (const e of events) {
        if (Date.parse(e.at) < since || Date.parse(e.at) > now) continue;
        if (!db.query('INSERT OR IGNORE INTO guard_seen VALUES (?,?)').run(e.id, now).changes) continue;
        db.query("INSERT OR IGNORE INTO guard_cases (id,pin,accountPin,model,statusCode,at,updated,stage) VALUES (?,?,?,?,?,?,?,'queued')")
          .run(e.id,e.nativePin,e.accountPin,e.model,e.statusCode,e.at,now);
      }
      const expires = now - 30 * 86400_000;
      db.query(`DELETE FROM guard_cases WHERE updated < ? AND stage NOT IN ${openStages}`).run(expires);
      db.query('DELETE FROM guard_seen WHERE received < ?').run(expires);
    }),
    update(id, stage, now, fields = {}) {
      const allowed = ['intent','probeModel','proof','followup','lastSlot','lastTry','accountId','label','stopped'];
      const entries = Object.entries(fields);
      if (entries.some(([k]) => !allowed.includes(k))) throw new Error('Unexpected fingerprint journal field');
      db.query('UPDATE guard_cases SET stage=?, updated=?' + entries.map(([k]) => ', '+k+'=?').join('') + ' WHERE id=?')
        .run(stage,now,...entries.map(([,v]) => v),id);
    },
    history(page = false) {
      return db.query('SELECT * FROM guard_cases ORDER BY updated DESC, rowid DESC LIMIT 100').all().reverse().map(r => ({
        id:r.id, accountPin:r.accountPin, model:r.model, statusCode:r.statusCode, at:r.at,
        stage:r.stage, updatedAt:new Date(r.updated).toISOString(), ...(page ? {accountId:r.accountId, label:r.label ?? '待核实账号'} : {}),
        detail:[explanation[r.stage],r.probeModel,r.proof,r.stopped ? '确认停用时间 '+new Date(r.stopped).toISOString() : null,r.followup].filter(Boolean).join(' · ').slice(0,550),
      }));
    },
  };
}

export function createLunaGuard({store, gateway, inspect, selectModel, now}) {
  const journal = store.guard;
  const enabledAt = () => store.get('lunaGuardEnabledAt');
  let task, controller;
  const update = (c,stage,fields) => journal.update(c.id,stage,now(),fields);
  const accountFor = async c => (await gateway.accounts('codex',true)).find(a => a.pin === c.pin && a.kind === 'account' && a.provider === 'codex');
  const manual = a => store.blocks('codex').some(b => b.accountId === a.accountId) || store.blockPending().some(b => b.accountId === a.accountId);
  const stillEnabled = (signal = controller?.signal) => { if (!enabledAt() || signal?.aborted) throw new ProbeError('cancelled'); };
  async function write(c,account,on,signal) {
    stillEnabled(signal);
    if (!gateway.canManage) { update(c,c.stage,{followup:'启停等待本机管理权限',lastTry:now()}); return; }
    if (manual(account)) { update(c,'released',{intent:null,followup:'账号已由手动屏蔽接管'}); return; }
    update(c,c.stage,{intent:on?'restore':'stop',lastTry:now()});
    const confirmed = () => update(c, on ? 'restored' : 'off', {
      intent: null, lastTry: now(), ...(!on ? {stopped: now(), followup: null} : {}),
    });
    try {
      await gateway.update(account,on);
      confirmed();
      return true;
    } catch (error) {
      const followup = '启停未确认 · ' + (error instanceof ProbeError ? error.code : 'gateway_unavailable');
      if (error instanceof ProbeError && (error.httpStatus >= 400 && error.httpStatus < 500 ||
          ['admin_required', 'account_unavailable'].includes(error.code))) {
        const refusedStop = !on && error.code === 'request_rejected';
        update(c, !on && !enabledAt() ? 'released' : c.stage, {
          intent: refusedStop ? 'refused_stop' : null, lastTry: now(),
          followup: refusedStop ? `宿主拒绝停用（HTTP ${error.httpStatus}）` : followup,
        });
        return;
      }
      // Only an ambiguous write needs reconciliation after a transport failure or restart.
      const actual = await accountFor(c);
      if (actual?.enabled === on && !manual(actual)) {
        confirmed();
        return true;
      }
      else update(c, c.stage, {
        intent: !on && actual?.enabled && error instanceof ProbeError && error.code === 'write_unverified' ? 'refused_stop' : null,
        lastTry: now(), followup,
      });
    }
  }
  async function work(c,slot,signal) {
    const a = await accountFor(c);
    stillEnabled();
    if (!a || manual(a)) { update(c,'released',{intent:null,followup:'账号已移除或由手动屏蔽接管'}); return; }
    if (c.stage === 'queued' || c.stage === 'checking') {
      if (!a.enabled) { update(c,'released',{followup:'账号已手动停用'}); return; }
      const model = c.probeModel || selectModel(a);
      if (!model || !a.models.includes(model) || !officialGPT(model) || luna(expectedModel(model))) {
        update(c,'inconclusive',{followup:'账号没有可检测的非 Luna 巡检型号'}); return;
      }
      update(c,'checking',{probeModel:model,accountId:a.accountId,label:a.label});
      const result = await inspect({...a,model,expected:expectedModel(model)},signal);
      stillEnabled();
      const evidence = result.evidence ?? [];
      const probeAnomaly = result.reason?.startsWith('luna_');
      const proof = probeAnomaly ? describeLuna(result.reason) : evidence.map(fingerprint).join(' / ') || result.reason || result.status;
      const lunaConfirmed = evidence.length === 2 && evidence.every(e => credible(e) && luna(e.accepted));
      if (!(lunaConfirmed || probeAnomaly && result.attributed)) {
        update(c,result.status === 'match' || result.status === 'mismatch' ? 'clear' : 'inconclusive',{proof}); return;
      }
      const fresh = await accountFor(c);
      stillEnabled();
      if (!fresh?.enabled || manual(fresh)) { update(c,'released',{proof,followup:'检测期间账号已停用或移除'}); return; }
      update(c,'pending_off',{proof,lastSlot:slot || null,lastTry:0});
      return;
    }
    if (c.intent === 'restore' && a.enabled) { update(c,'restored',{intent:null}); return; }
    if (c.stage === 'pending_off' && !a.enabled) {
      update(c,c.intent === 'stop' ? 'off' : 'released',{intent:null,...(c.intent === 'stop' ? {stopped:now()} : {})}); return;
    }
    if (c.stage === 'off' && a.enabled) {
      const alternatives = (await gateway.accounts('codex',false)).some(x=> x.kind === 'account' && x.accountId !== a.accountId && x.enabled);
      update(c,alternatives ? 'released' : 'pending_off',{intent:null,followup:alternatives ? '宿主账号已另行启用' : '宿主已让唯一当前登录重新接收流量',lastTry:now()});
      return;
    }
    if (slot && Date.parse(slot) > Date.parse(c.at) && c.lastSlot !== slot) {
      if (!a.models.includes(c.probeModel)) { update(c,c.stage,{lastSlot:slot,followup:'原检测型号已不可用'}); return; }
      const result = await inspect({...a,model:c.probeModel,expected:expectedModel(c.probeModel)},signal);
      stillEnabled();
      const ev = result.evidence ?? [];
      const fresh = await accountFor(c);
      stillEnabled();
      const followup = '定期复测 '+(result.reason?.startsWith('luna_') ? describeLuna(result.reason)
        : ev.map(fingerprint).join(' / ') || result.reason || result.status);
      if (recovered(result) && fresh && !manual(fresh)) {
        if (!fresh.enabled && c.stage === 'off') {
          update(c,'off',{lastSlot:slot,followup});
          await write(c,fresh,true);
        } else update(c,'released',{intent:null,lastSlot:slot,followup});
      } else update(c,c.stage,{lastSlot:slot,followup,lastTry:now()});
      return;
    }
  }
  function run(slot, accountIds) {
    if (task || !enabledAt()) return;
    const cases = journal.open(), current = now();
    const candidate = cases.find(c => {
      if (['queued','checking'].includes(c.stage) || c.intent === 'stop' || c.intent === 'restore') return current - c.lastTry >= 60_000;
      return ['off','pending_off'].includes(c.stage) && accountIds?.includes(c.accountId) && slot &&
        c.lastSlot !== slot && Date.parse(slot) > Date.parse(c.at) && current-c.lastTry >= 15_000;
    });
    if (!candidate) return;
    controller = new AbortController();
    journal.attempted(candidate.id,current);
    task = work(candidate,slot,controller.signal).catch(error => {
      if (controller.signal.aborted || error instanceof ProbeError && error.code==='cancelled') return;
      const current = journal.open().find(c => c.id === candidate.id);
      if (current) update(current, current.stage, {lastTry:now(),followup:'等待重试 · '+(error instanceof ProbeError ? error.code : 'gateway_unavailable')});
    }).finally(()=>{ task=undefined;controller=undefined; });
  }
  const isolated = account => journal.open().find(c => c.stage === 'off' && c.pin === account.pin && c.accountId === account.accountId);
  return {
    busy:()=>Boolean(task), idle:()=>task, stop:()=>controller?.abort(),
    enabled:()=>!!enabledAt(), history:()=>journal.history(true), run,
    async confirmStop(id) {
      if (!gateway.canManage) throw new ProbeError('admin_required');
      const c = journal.open().find(item => item.id === id && item.stage === 'pending_off');
      if (!c || !enabledAt()) throw new ProbeError('invalid_selection');
      const account = await accountFor(c);
      if (!account?.enabled || account.accountId !== c.accountId || manual(account)) throw new ProbeError('invalid_selection');
      return Boolean(await write(c, account, false));
    },
    recheckModel(account) {
      const model = isolated(account)?.probeModel;
      return model && account.models.includes(model) && officialGPT(model) && !luna(expectedModel(model)) ? model : undefined;
    },
    async recheck(account, result, signal) {
      if (!enabledAt() || !gateway.canManage || signal.aborted || !recovered(result)) return;
      const c = isolated(account);
      if (!c || manual(account)) return;
      try {
        const fresh = await accountFor(c);
        if (!enabledAt() || signal.aborted || fresh?.enabled !== false || fresh.accountId !== account.accountId ||
            !fresh.models.includes(account.model) || manual(fresh)) return;
        update(c,'off',{followup:'手动复检 '+result.evidence.map(fingerprint).join(' / ')});
        return await write(c,fresh,true,signal) ? 'restored' : 'restore_unconfirmed';
      } catch {
        return 'restore_unconfirmed';
      }
    },
    configure(enabled) {
      if (typeof enabled !== 'boolean') throw new ProbeError('invalid_request');
      if (enabled && !gateway.canManage) throw new ProbeError('admin_required');
      if (enabled !== !!enabledAt()) {
        store.set('lunaGuardEnabledAt',enabled ? now() : null);
        if (!enabled) for (const c of journal.open()) {
          if (c.stage === 'checking' || c.stage === 'queued' || c.stage === 'pending_off' && c.intent !== 'stop') {
            update(c,'released',{intent:null,followup:'已关闭自动处置'});
          }
        }
      }
      if (!enabled) controller?.abort();
      return {enabled};
    },
    accept(events) {
      if (!Array.isArray(events) || events.length>12 || events.some(e=>!e || typeof e.id !== 'string' || !/^[\w-]{43}$/.test(e.id) ||
        typeof e.accountPin !== 'string' || !/^[\w-]{43}$/.test(e.accountPin) || typeof e.nativePin !== 'string' || !/^codex\/[a-zA-Z0-9_-]{1,128}$/.test(e.nativePin) ||
        typeof e.model !== 'string' || e.model.length>512 || !Number.isInteger(e.statusCode) || e.statusCode<500 || e.statusCode>599 ||
        typeof e.at!=='string' || !Number.isFinite(Date.parse(e.at)))) throw new ProbeError('invalid_incident');
      const since=enabledAt(); if(since && events.length) journal.add(events,since,now());
      return {history:journal.history()};
    },
    manualOverride(accountId) {
      const c=journal.open().find(c=>c.accountId===accountId);
      if(c) update(c,'released',{intent:null,followup:'账号已由手动操作接管'});
    },
    blocks:()=>journal.open().filter(c=>c.stage==='off').map(c=>({accountId:c.accountId,provider:'codex',label:c.label,at:c.updated})),
  };
}
