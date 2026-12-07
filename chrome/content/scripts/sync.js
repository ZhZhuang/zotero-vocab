/* global Zotero, setTimeout, clearTimeout */
// One stored JSON attachment transports the whole vocabulary.
Zotero.Vocab.Sync = (() => {
 const PREFIX = 'vocab-sync-v1:';
 let active = false, observer = null, timer = null, running = null, again = false;
 let error = null, pollTimer = null;
 const MARKER = "zotero-vocab:sync-file:v1";
 const store = () => Zotero.Vocab.Store;
 const clone = v => JSON.parse(JSON.stringify(v));
 const signature = r => JSON.stringify(r);
 function portable(value, kind) {
  const v = clone(value);
  if (kind === 'entry') for (const c of v.contexts || []) {
   if (!c.sourceLibrary && c.libraryID != null) {
    if (c.libraryID === Zotero.Libraries.userLibraryID) c.sourceLibrary = 'user';
    else {
     const groupID = Zotero.Groups.getGroupIDFromLibraryID(c.libraryID);
     if (groupID) c.sourceLibrary = 'group:' + groupID;
    }
   }
   if (c.sourceLibrary) { delete c.itemID; delete c.attachmentID; delete c.libraryID; }
  }
  return v;
 }
 function capture(queue = true) {
  if (!active) return;
  const d = store().syncData();
  const records = d._syncRecords ||= {};
  const current = new Map();
  for (const [kind, values] of [['entry', d.entries], ['field', d.fields]]) {
   for (const value of values) current.set(kind + ':' + value.id, {kind, value: portable(value, kind)});
  }
  let clock = Math.max(Date.now(), ...Object.values(records).map(r => r.clock || 0));
  for (const key of new Set([...Object.keys(records), ...current.keys()])) {
   const next = current.get(key) || {kind: records[key].kind, value: null};
   if (!records[key] || signature(records[key].value) !== signature(next.value)) {
    records[key] = {...next, clock: ++clock};
   }
  }
  if (queue) schedule();
 }
 function schedule() {
  if (!active) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; void run(); }, 1500);
 }
 function decode(item) {
  if (!item.isNote() || item.deleted) return null;
  const html = item.getNote();
  const match = html.match(/vocab-sync-v1:([A-Za-z0-9%_.!~*'()-]+)/);
  if (!match) return null;
  const payload = JSON.parse(decodeURIComponent(match[1]));
  if (payload.version !== 1 || !['entry','field'].includes(payload.record?.kind)
   || !Number.isSafeInteger(payload.record.clock) || typeof payload.key !== 'string'
   || !payload.key.startsWith(payload.record.kind + ':')) throw Error('Invalid vocabulary sync note');
  const v = payload.record.value;
  if (v !== null && (!v || payload.key !== payload.record.kind + ':' + v.id
    || (payload.record.kind === 'entry' && (!Array.isArray(v.contexts) || typeof v.term !== 'string')))) throw Error('Invalid vocabulary record');
  return payload;
 }
 function newer(a, b) {
  return !b || a.clock > b.clock || (a.clock === b.clock && signature(a) > signature(b));
 }
 async function reconcile() {
  if (!store().health().diskOK) throw Error('本地数据不可读，暂停同步以保护收藏');
  const runner = Zotero.Sync.Runner;
  if (runner.syncInProgress) return;
  const libraryID = Zotero.Libraries.userLibraryID;
  const items = await Zotero.Items.getAll(libraryID, true, false);
  const parents = items.filter(item => item.isRegularItem() && item.getField('extra') === MARKER);
  if (parents.length > 1) throw Error('发现多个生词本同步条目，请保留同一个同步条目后重试');
  let parent = parents[0];
  // Read old 0.4.0 notes once for migration; never create or update notes.
  const legacy = {};
  if (!store().syncData()._attachmentSyncMigrated) {
   for (const item of items) {
    if (!item.isNote() || item.deleted) continue;
    await item.loadDataType('note');
    const payload = decode(item);
    if (payload && newer(payload.record, legacy[payload.key])) legacy[payload.key] = payload.record;
   }
  }
  if (!parent) {
   parent = new Zotero.Item('document');
   parent.libraryID = libraryID;
   parent.setField('title', '生词本 · 同步数据');
   parent.setField('extra', MARKER);
   await parent.saveTx();
  }
  await parent.loadDataType('childItems');
  const attachments = (await Zotero.Items.getAsync(parent.getAttachments()))
   .filter(item => !item.deleted && item.isStoredFileAttachment() && item.attachmentFilename === 'vocab.json');
  if (attachments.length > 1) throw Error('同步条目下有多个 vocab.json，请先解决重复附件');
  let attachment = attachments[0];
  let path, remote = {}, remoteFormat = null, remoteFormatted = false;
  const local = Zotero.Sync.Storage.Local;
  if (attachment) {
   // Do not overwrite a file waiting for remote download or conflict resolution.
   const state = attachment.attachmentSyncState;
   if (state === local.SYNC_STATE_TO_DOWNLOAD) {
    await runner.downloadFile(attachment);
    return;
   }
   if (state !== local.SYNC_STATE_IN_SYNC && state !== local.SYNC_STATE_TO_UPLOAD) return;
   path = await attachment.getFilePathAsync();
   if (!path) {
    await runner.downloadFile(attachment);
    path = await attachment.getFilePathAsync();
    if (!path) throw Error('同步附件尚未下载，请启用附件同步并完成下载');
   }
   const storedText = await IOUtils.readUTF8(path);
   const stored = JSON.parse(storedText);
   remoteFormatted = storedText.trim() === JSON.stringify(stored, null, 2);
   remoteFormat = stored.syncFormat;
   const raw = store().expand(stored);
   if (![1, 2].includes(remoteFormat) || !raw._syncRecords || typeof raw._syncRecords !== 'object') throw Error('同步附件格式无效，已停止写入');
   remote = raw._syncRecords;
   for (const [key, record] of Object.entries(remote)) {
    if (!['entry', 'field'].includes(record?.kind) || !Number.isSafeInteger(record.clock)
     || !key.startsWith(record.kind + ':') || (record.value !== null && (!record.value || key !== record.kind + ':' + record.value.id))) throw Error('同步附件记录损坏');
   }
  }
  capture(false);
  const merged = clone(store().syncData()._syncRecords);
  for (const records of [legacy, remote]) for (const [key, record] of Object.entries(records)) {
   if (newer(record, merged[key])) merged[key] = record;
  }
  store().applySync(merged);
  store().syncData()._attachmentSyncMigrated = true;
  await store().flush();
  if (attachment && remoteFormat === 2 && remoteFormatted && signature(merged) === signature(remote)) { error = null; return; }
  const snapshot = {syncFormat:1, version:1, fields:Object.values(merged).filter(r => r.kind === 'field' && r.value).map(r => r.value),
   entries:Object.values(merged).filter(r => r.kind === 'entry' && r.value).map(r => r.value), _syncRecords:merged};
  const bytes = new TextEncoder().encode(JSON.stringify(store().compact(snapshot), null, 2));
  if (!attachment) {
   const staging = store().health().file + '.sync.json';
   await IOUtils.write(staging, bytes, {tmpPath: staging + '.tmp'});
   attachment = await Zotero.Attachments.importFromFile({file:staging, parentItemID:parent.id,
    title:'vocab.json', fileBaseName:'vocab', contentType:'application/json'});
  } else {
   if (runner.syncInProgress) { schedule(); return; }
   await IOUtils.write(path, bytes, {tmpPath:path + '.tmp'});
  }
  attachment.attachmentSyncState = local.SYNC_STATE_TO_UPLOAD;
  await attachment.saveTx();
  runner.setSyncTimeout(3);
  error = null;
 }
 function poll() {
  if (!active) return;
  pollTimer = setTimeout(() => { void run().finally(poll); }, 10000);
 }

 function run() {
  if (running) { again = true; return running; }
  running = reconcile().catch(e => {
   const message = String(e.message || e); Zotero.logError(e);
   if (error !== message) Zotero.Vocab.Capture?.toast('生词本同步失败：' + message);
   error = message;
  }).finally(() => { running = null; if (again) { again = false; schedule(); } });
  return running;
 }
 async function init() {
  if (!store().health().diskOK) return;
  active = true;
  capture();
  observer = Zotero.Notifier.registerObserver({notify() { schedule(); }}, ['item'], 'vocab-sync');
  await run();
  poll();
 }
 async function uninit() {
  active = false;
  if (timer) clearTimeout(timer);
  if (pollTimer) clearTimeout(pollTimer);
  if (observer !== null) Zotero.Notifier.unregisterObserver(observer);
  if (running) await running;
 }
 return {init, uninit, capture, run, status: () => ({active, error})};
})();
