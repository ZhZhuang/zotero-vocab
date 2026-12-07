/* global Zotero, Services, IOUtils, PathUtils, Ci */
/**
 * store.js —— 生词本数据层
 *
 * 设计要点：
 * 1) 本地缓存以单个 JSON 文件存放在 Zotero 数据目录下的 vocab/ 目录；同步模块另写一个存储型 JSON 附件，
 *    本地 JSON 便于手动备份和离线读取。
 * 2) 写入采用「临时文件 + 原子替换」，并带自动备份与损坏恢复。
 * 3) 每条词条以归一化后的词汇为唯一键：重复收藏同一个词会合并上下文并累加命中次数，
 *    命中次数即为「领域高频词」的天然指标。
 */
Zotero.Vocab.Store = (function () {
	const PB = "extensions.zotero.vocab.";
	const PREF_TYPES = { bool: "Bool", int: "Int", string: "Char" };
	const PREF_DEFAULTS = [
		["shortcut", "string", "Ctrl+Alt+W"],
		["fontSize", "int", 15],
		["translationProvider", "string", "bing"],
		["audioProvider", "string", "bing"],
		["languageFallback", "bool", true],
		["autoTranslate", "bool", true],
		["autoDefinition", "bool", true],
		["defaultField", "string", ""],
		["autoBackup", "bool", true],
		["backupKeep", "int", 10],
		["dataDir", "string", ""],
		["contextMaxLen", "int", 480],
		["showToast", "bool", true],
		["autoFromAnnotation", "bool", false],
		["noteTargetCollection", "string", ""]
	];

	const SLOG = typeof vocabLog === "function" ? vocabLog : function () {};

	let data = null;
	let saveTimer = null;
	let flushing = null;
	/** 磁盘可用标志：false 表示降级为纯内存模式，界面仍可用但不落盘 */
	let _diskOK = false;
	let _lastError = null;
	const listeners = new Set();

	/* ------------------------------------------------------------------ *
	 * 首选项
	 * ------------------------------------------------------------------ */
	function setDefaultPrefs() {
		const branch = Services.prefs.getDefaultBranch(PB);
		for (const [name, type, value] of PREF_DEFAULTS) {
			try {
				branch["set" + PREF_TYPES[type] + "Pref"](name, value);
			} catch (e) {
				Zotero.logError(e);
			}
		}
	}
	function getPref(name, type = "string") {
		try {
			return Services.prefs["get" + PREF_TYPES[type] + "Pref"](PB + name);
		} catch (e) {
			const def = PREF_DEFAULTS.find((d) => d[0] === name);
			return def ? def[2] : null;
		}
	}
	function setPref(name, type, value) {
		try {
			Services.prefs["set" + PREF_TYPES[type] + "Pref"](PB + name, value);
		} catch (e) {
			Zotero.logError(e);
		}
	}

	/* ------------------------------------------------------------------ *
	 * 路径工具
	 * ------------------------------------------------------------------ */
	/**
	 * 路径工具
	 *
	 * 关键：Windows 上必须使用反斜杠。IOUtils 只接受原生路径格式，
	 * `C:\Users\...\Zotero/vocab` 这类混合分隔符会抛
	 * NS_ERROR_FILE_UNRECOGNIZED_PATH（"could not parse path"），
	 * 正是本插件早期「装上了但什么都没有」的根因。
	 */
	function isWindows() {
		try {
			if (typeof Zotero.isWin === "boolean") return Zotero.isWin;
		} catch (e) {}
		try {
			if (typeof Zotero.platform === "string") return Zotero.platform.toLowerCase().indexOf("win") === 0;
		} catch (e) {}
		try {
			return Services.appinfo.OS === "WINNT";
		} catch (e) {}
		return false;
	}
	/** 把任意分隔符统一成当前平台的原生形式 */
	function normalize(p) {
		if (!p) return p;
		let s = String(p).replace(/\\/g, "/").replace(/([^:])\/{2,}/g, "$1/");
		if (isWindows()) s = s.replace(/\//g, "\\");
		return s;
	}
	function join(...parts) {
		const segs = parts.filter(Boolean).map(normalize);
		if (!segs.length) return "";
		// 首选 Firefox 官方跨平台工具
		if (typeof PathUtils !== "undefined" && PathUtils && typeof PathUtils.join === "function") {
			try {
				return PathUtils.join(...segs);
			} catch (e) {}
		}
		const sep = isWindows() ? "\\" : "/";
		let out = segs[0];
		for (let i = 1; i < segs.length; i++) {
			let s = segs[i];
			if (out.endsWith(sep)) out = out.slice(0, -sep.length);
			if (s.startsWith(sep)) s = s.slice(sep.length);
			out += sep + s;
		}
		return out;
	}
	function dataRoot() {
		const custom = getPref("dataDir");
		if (custom) return normalize(custom);
		try {
			if (Zotero.DataDirectory && Zotero.DataDirectory.dir) {
				return normalize(Zotero.DataDirectory.dir);
			}
		} catch (e) {}
		try {
			return normalize(Zotero.getZoteroDirectory().path);
		} catch (e) {}
		try {
			return normalize(Services.dirsvc.get("ProfD", Ci.nsIFile).path);
		} catch (e) {}
		return ".";
	}
	function baseDir() {
		return join(dataRoot(), "vocab");
	}
	function filePath() {
		return join(baseDir(), "vocab.json");
	}
	function backupDir() {
		return join(baseDir(), "backups");
	}

	/* ------------------------------------------------------------------ *
	 * 载入 / 保存 / 备份
	 * ------------------------------------------------------------------ */
	function blank() {
		return {
			version: 1,
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			fields: [{ id: "f_unsorted", name: "未分类", color: "#94a3b8", builtin: true }],
			entries: []
		};
	}

	/** Disk format 2 keeps values once; full records exist only in memory. */
	function compact(raw) {
		const out = JSON.parse(JSON.stringify(raw));
		const records = out._syncRecords;
		if (!records) return out;
		const meta = Object.create(null);
		// Use the saved record values for comparison after restart, including
		// changes that have not yet been captured by the sync subsystem.
		const values = new Map();
		for (const [kind, list] of [["entry", out.entries], ["field", out.fields]]) {
			for (const value of list || []) values.set(kind + ":" + value.id, value);
		}
		for (const [key, r] of Object.entries(records)) {
			meta[key] = { clock: r.clock };
			if (r.value === null) meta[key].deleted = true;
			else if (JSON.stringify(r.value) !== JSON.stringify(values.get(key))) {
				// Rare pending edits / pre-migration source IDs: preserve the baseline.
				meta[key].baseline = r.value;
			}
		}
		delete out._syncRecords;
		out._syncMeta = meta;
		out.syncFormat = 2;
		return out;
	}
	function expand(raw) {
		if (raw.syncFormat !== 2) return raw;
		if (!raw._syncMeta || typeof raw._syncMeta !== "object" || Array.isArray(raw._syncMeta)
			|| !Array.isArray(raw.entries) || !Array.isArray(raw.fields)) throw new Error("Invalid compact vocabulary file");
		const values = new Map();
		for (const [kind, list] of [["entry", raw.entries], ["field", raw.fields]]) {
			for (const value of list) values.set(kind + ":" + value.id, value);
		}
		const records = Object.create(null);
		for (const [key, meta] of Object.entries(raw._syncMeta)) {
			const kind = key.split(":")[0];
			if (!["entry", "field"].includes(kind) || !Number.isSafeInteger(meta?.clock)) throw new Error("Invalid sync metadata");
			const value = meta.deleted ? null : (meta.baseline || values.get(key));
			if (value === undefined || (value !== null && key !== kind + ":" + value.id)) throw new Error("Missing sync record value");
			records[key] = {kind, value: JSON.parse(JSON.stringify(value)), clock: meta.clock};
		}
		const out = {...raw, _syncRecords: records};
		delete out._syncMeta;
		delete out.syncFormat;
		return out;
	}

	function migrate(raw) {
		const d = Object.assign(blank(), expand(raw || {}));
		d.version = 1;
		if (!Array.isArray(d.fields) || !d.fields.length) d.fields = blank().fields;
		if (!d.fields.find((f) => f.id === "f_unsorted")) {
			d.fields.unshift(blank().fields[0]);
		}
		if (!Array.isArray(d.entries)) d.entries = [];
		for (const e of d.entries) {
			if (!e.id) e.id = uid("e_");
			if (!Array.isArray(e.contexts)) e.contexts = [];
			if (!Array.isArray(e.fields)) e.fields = [];
			if (typeof e.count !== "number") e.count = e.contexts.length || 1;
			if (typeof e.mastery !== "number") e.mastery = 0;
			if (!e.createdAt) e.createdAt = new Date().toISOString();
			if (!e.updatedAt) e.updatedAt = e.createdAt;
			if (!Array.isArray(e.tags)) e.tags = [];
		}
		return d;
	}

	async function init() {
		setDefaultPrefs();
		try {
			await IOUtils.makeDirectory(baseDir(), { createAncestors: true });
			// 必须先置位：load() 里首次创建数据文件时会调用 saveNow()，
			// 而 saveNow() 见到 _diskOK=false 会直接返回（误判为内存模式），
			// 结果数据目录被创建出来却始终没有 vocab.json。
			_diskOK = true;
			await load();
			SLOG("Store ready; dataDir=" + baseDir() + " entries=" + data.entries.length);
		} catch (e) {
			// 磁盘不可用时不能让整个插件失去界面：降级为纯内存模式
			_diskOK = false;
			_lastError = (e && e.message) || String(e);
			SLOG("Store DISABLED (memory-only): " + _lastError);
			try {
				Zotero.logError(e);
			} catch (e2) {}
			data = blank();
		}
		return { diskOK: _diskOK, error: _lastError };
	}

	async function readText(path) {
		if (typeof IOUtils.readUTF8 === "function") return IOUtils.readUTF8(path);
		const raw = await IOUtils.read(path);
		return typeof raw === "string" ? raw : new TextDecoder().decode(raw);
	}

	async function load() {
		const p = filePath();
		if (await IOUtils.exists(p)) {
			try {
				const text = await readText(p);
				data = migrate(JSON.parse(text));
			} catch (e) {
				Zotero.logError(e);
				// Preserve the original file and disable writes on load failure.
				throw e;
			}
		} else {
			data = blank();
			await saveNow();
		}
		return data;
	}

	async function saveNow() {
		if (!data) return false;
		data.updatedAt = new Date().toISOString();
		const p = filePath();
		const json = JSON.stringify(compact(data), null, 2);
		if (!_diskOK) {
			SLOG("saveNow skipped (memory mode), entries=" + data.entries.length);
			return false;
		}
		try {
			// 本机 Firefox 的 IOUtils.write 不接受字符串（"Argument 2 is not an object"），
			// 统一传 Uint8Array 最稳妥；encoding 选项仅在 data 为字符串时有意义，传字节时省略。
			await IOUtils.write(p, new TextEncoder().encode(json), { tmpPath: p + ".tmp" });
			_lastError = null;
			SLOG("saveNow OK -> " + p + " (" + data.entries.length + " entries)");
			return true;
		} catch (e) {
			_lastError = (e && e.message) || String(e);
			SLOG("saveNow IOUtils FAILED: " + _lastError);
			// 退路：改用 Zotero 自带的文件 API（接受 nsIFile）
			try {
				const file = Components.classes["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
				file.initWithPath(p);
				await Zotero.File.putContentsAsync(file, json);
				SLOG("saveNow fallback(Zotero.File) OK -> " + p);
				return true;
			} catch (e2) {
				_lastError = (e2 && e2.message) || String(e2);
				SLOG("saveNow fallback FAILED: " + _lastError);
				try {
					Zotero.logError(e2);
				} catch (e3) {}
				return false;
			}
		}
	}

	function saveSoon(delay = 800) {
		if (saveTimer) clearTimeout(saveTimer);
		saveTimer = setTimeout(() => {
			saveTimer = null;
			flush();
		}, delay);
	}

	function flush() {
		if (flushing) return flushing;
		flushing = saveNow()
			.catch((e) => Zotero.logError(e))
			.then(() => {
				flushing = null;
			});
		return flushing;
	}

	async function backup(tag = "auto") {
		if (!_diskOK) return null;
		try {
			await IOUtils.makeDirectory(backupDir(), { createAncestors: true });
			const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
			const target = join(backupDir(), `vocab-${stamp}-${tag}.json`);
			if (await IOUtils.exists(filePath())) {
				const text = await readText(filePath());
				await IOUtils.write(target, new TextEncoder().encode(text));
			}
			await pruneBackups();
			return target;
		} catch (e) {
			Zotero.logError(e);
			return null;
		}
	}

	async function pruneBackups() {
		try {
			const keep = Number(getPref("backupKeep", "int")) || 10;
			const files = await IOUtils.getChildren(backupDir());
			const infos = [];
			for (const f of files) {
				const info = await IOUtils.stat(f);
				infos.push({ path: f, mtime: info.lastModified });
			}
			infos.sort((a, b) => b.mtime - a.mtime);
			for (const info of infos.slice(keep)) {
				await IOUtils.remove(info.path, { ignoreAbsent: true });
			}
		} catch (e) {}
	}

	/* ------------------------------------------------------------------ *
	 * 工具
	 * ------------------------------------------------------------------ */
	function uid(prefix) {
		return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
	}
	function norm(s) {
		return (s || "").replace(/\s+/g, " ").trim();
	}
	function termKey(t) {
		return norm(t).toLowerCase();
	}
	function clip(s, max) {
		s = norm(s);
		if (s.length <= max) return s;
		return s.slice(0, max - 1).replace(/\s+\S*$/, "") + "…";
	}

	function onChange(fn) {
		listeners.add(fn);
		return () => listeners.delete(fn);
	}
	function emit() {
		if (!data) return;
		data.updatedAt = new Date().toISOString();
		Zotero.Vocab.Sync?.capture();
		saveSoon();
		if (getPref("autoBackup", "bool")) {
			// 每 20 次变更做一次自动备份，避免频繁写盘
			data._changes = (data._changes || 0) + 1;
			if (data._changes >= 20) {
				data._changes = 0;
				backup("auto");
			}
		}
		for (const fn of listeners) {
			try {
				fn();
			} catch (e) {
				Zotero.logError(e);
			}
		}
	}

	/* ------------------------------------------------------------------ *
	 * 领域分类（fields）
	 * ------------------------------------------------------------------ */
	function fields() {
		return data.fields.slice();
	}
	function fieldById(id) {
		return data.fields.find((f) => f.id === id) || null;
	}
	const FIELD_COLORS = ["#4f46e5", "#0891b2", "#16a34a", "#d97706", "#dc2626", "#9333ea", "#0d9488"];
	function addField(name, color) {
		name = norm(name);
		if (!name) return null;
		const exist = data.fields.find((f) => f.name.toLowerCase() === name.toLowerCase());
		if (exist) return exist;
		const f = {
			id: uid("f_"),
			name,
			color: color || FIELD_COLORS[data.fields.length % FIELD_COLORS.length]
		};
		data.fields.push(f);
		emit();
		return f;
	}
	function renameField(id, name) {
		const f = fieldById(id);
		if (!f || f.builtin) return;
		f.name = norm(name) || f.name;
		emit();
	}
	function removeField(id, reassignTo = "f_unsorted") {
		const idx = data.fields.findIndex((f) => f.id === id);
		if (idx < 0 || data.fields[idx].builtin) return;
		data.fields.splice(idx, 1);
		for (const e of data.entries) {
			e.fields = e.fields.map((x) => (x === id ? reassignTo : x));
			if (!e.fields.length) e.fields.push(reassignTo);
		}
		emit();
	}

	/* ------------------------------------------------------------------ *
	 * 词条（entries）
	 * ------------------------------------------------------------------ */
	function entries() {
		return data.entries.slice();
	}
	function get(id) {
		return data.entries.find((e) => e.id === id) || null;
	}
	function findByTerm(term) {
		const k = termKey(term);
		return data.entries.find((e) => termKey(e.term) === k) || null;
	}

	/**
	 * 新增 / 合并一条收藏
	 * @param {Object} p {term, context{text,pageLabel,itemID,libraryID,key,title,authors,year},
	 *                    fields:[id], definition, note, reading, pos, tags:[]}
	 * @returns {{entry:Object, merged:boolean}}
	 */
	function add(p) {
		const term = norm(p.term);
		if (!term) return null;
		const maxLen = Number(getPref("contextMaxLen", "int")) || 480;
		const ctx = p.context
			? Object.assign({ id: uid("c_"), at: new Date().toISOString() }, p.context, {
					text: clip(p.context.text, maxLen)
				})
			: null;

		let entry = findByTerm(term);
		let merged = false;
		// 收录时自动填入的释义就是上下文原句；这里同步成截断后的文本，
		// 保证「释义 == 原文」的判断准确（否则卡片会把同一句话展示两遍）。
		let definition = norm(p.definition);
		if (definition && ctx && norm(p.context.text) === definition) definition = ctx.text;
		if (entry) {
			merged = true;
			if (ctx && !entry.contexts.some((c) => c.text === ctx.text && c.pageLabel === ctx.pageLabel)) {
				entry.contexts.push(ctx);
			}
			entry.count = (entry.count || 1) + 1;
			if (definition && !entry.definition) entry.definition = definition;
			if (p.note && !entry.note) entry.note = norm(p.note);
			if (p.reading && !entry.reading) entry.reading = norm(p.reading);
			if (p.pos && !entry.pos) entry.pos = norm(p.pos);
		} else {
			entry = {
				id: uid("e_"),
				term,
				reading: norm(p.reading),
				pos: norm(p.pos),
				definition,
				note: norm(p.note),
				fields: [],
				tags: p.tags || [],
				mastery: Number(getPref("masteryDefault", "int")) || 0,
				count: 1,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				contexts: ctx ? [ctx] : []
			};
			data.entries.unshift(entry);
		}

		const ids = (p.fields && p.fields.length ? p.fields : [getPref("defaultField") || "f_unsorted"])
			.filter(Boolean)
			.filter((id) => !!fieldById(id));
		for (const id of ids) {
			if (!entry.fields.includes(id)) entry.fields.push(id);
		}
		if (!entry.fields.length) entry.fields.push("f_unsorted");
		if (p.tags && p.tags.length) {
			entry.tags = Array.from(new Set(entry.tags.concat(p.tags)));
		}

		entry.updatedAt = new Date().toISOString();
		emit();
		return { entry, merged };
	}

	function update(id, patch) {
		const e = get(id);
		if (!e) return null;
		Object.assign(e, patch, { updatedAt: new Date().toISOString() });
		if (patch.term) e.term = norm(patch.term);
		emit();
		return e;
	}

	function remove(ids) {
		const set = new Set(Array.isArray(ids) ? ids : [ids]);
		data.entries = data.entries.filter((e) => !set.has(e.id));
		emit();
	}

	function removeContext(entryID, contextID) {
		const e = get(entryID);
		if (!e) return;
		e.contexts = e.contexts.filter((c) => c.id !== contextID);
		if (!e.contexts.length && e.count > 1) e.count -= 1;
		emit();
	}

	/* ------------------------------------------------------------------ *
	 * 检索
	 * ------------------------------------------------------------------ */
	function search(opts = {}) {
		// 字母序默认升序（a→z）；其余排序（最近更新/收录/次数）默认降序更合理
		const descDefault = opts.sort === "term" ? false : true;
		const { q = "", fieldId = "", itemID = null, mastery = null, sort = "updated", desc = descDefault } = opts;
		const needle = norm(q).toLowerCase();
		let list = data.entries.filter((e) => {
			if (fieldId && !e.fields.includes(fieldId)) return false;
			if (mastery !== null && Number(e.mastery) !== Number(mastery)) return false;
			if (!needle) return true;
			const hay = [
				e.term,
				e.definition,
				e.note,
				e.reading,
				e.pos,
				e.tags.join(" "),
				(e.fields || []).map((id) => (fieldById(id) || {}).name || "").join(" "),
				(e.contexts || [])
					.map((c) => `${c.text} ${c.title || ""} ${c.authors || ""} ${c.pageLabel || ""}`)
					.join(" ")
			]
				.join(" \n ")
				.toLowerCase();
			return hay.includes(needle);
		});

		if (itemID !== null && itemID !== undefined && itemID !== "") {
			list = list.filter((e) => e.contexts.some((c) => String(c.itemID) === String(itemID)));
		}

		const dir = desc ? -1 : 1;
		const val = (e) => {
			switch (sort) {
				case "term":
					return e.term.toLowerCase();
				case "count":
					return e.count || 0;
				case "mastery":
					return e.mastery || 0;
				case "created":
					return e.createdAt;
				default:
					return e.updatedAt;
			}
		};
		list.sort((a, b) => {
			const x = val(a),
				y = val(b);
			if (x < y) return -1 * dir;
			if (x > y) return 1 * dir;
			return 0;
		});
		return list;
	}

	/** 来源文献清单（供「按文献浏览」视图使用） */
	function sources() {
		const map = new Map();
		for (const e of data.entries) {
			for (const c of e.contexts) {
				const key = c.itemID || c.title || "unknown";
				if (!map.has(key)) {
					map.set(key, {
						itemID: c.itemID,
						key: c.key,
						title: c.title || "(未知文献)",
						authors: c.authors || "",
						year: c.year || "",
						count: 0,
						lastAt: c.at
					});
				}
				const s = map.get(key);
				s.count += 1;
				if ((c.at || "") > (s.lastAt || "")) s.lastAt = c.at;
			}
		}
		return Array.from(map.values()).sort((a, b) => (b.lastAt || "").localeCompare(a.lastAt || ""));
	}

	/** 统计：总量、分类分布、高频词、近 30 天增长、来源 TOP */
	function stats() {
		const byField = data.fields.map((f) => ({
			id: f.id,
			name: f.name,
			color: f.color,
			count: data.entries.filter((e) => e.fields.includes(f.id)).length
		}));
		const top = data.entries
			.slice()
			.sort((a, b) => (b.count || 0) - (a.count || 0))
			.slice(0, 20);
		const days = [];
		const today = new Date();
		for (let i = 29; i >= 0; i--) {
			const d = new Date(today.getTime() - i * 86400000);
			const key = d.toISOString().slice(0, 10);
			days.push({ key, count: 0 });
		}
		const index = new Map(days.map((d) => [d.key, d]));
		for (const e of data.entries) {
			const k = (e.createdAt || "").slice(0, 10);
			if (index.has(k)) index.get(k).count += 1;
		}
		const mastery = [0, 0, 0, 0, 0, 0];
		for (const e of data.entries) mastery[Math.min(5, Math.max(0, Number(e.mastery) || 0))] += 1;
		return {
			total: data.entries.length,
			contexts: data.entries.reduce((n, e) => n + (e.contexts ? e.contexts.length : 0), 0),
			fields: data.fields.length,
			byField,
			top,
			days,
			mastery,
			sources: sources().slice(0, 10)
		};
	}

	/* ------------------------------------------------------------------ *
	 * 导入 / 导出 / 清空
	 * ------------------------------------------------------------------ */
	async function exportJSON() {
		return JSON.stringify(compact(data), null, 2);
	}
	async function importJSON(text, mode = "merge") {
		const incoming = migrate(JSON.parse(text));
		if (mode === "replace") {
			await backup("before-import");
			data = incoming;
		} else {
			// 合并：分类按名称对齐，词条按 term 对齐
			const nameToId = new Map(data.fields.map((f) => [f.name.toLowerCase(), f.id]));
			for (const f of incoming.fields) {
				if (f.builtin) continue;
				if (!nameToId.has(f.name.toLowerCase())) {
					const created = addField(f.name, f.color);
					nameToId.set(f.name.toLowerCase(), created.id);
				}
			}
			for (const e of incoming.entries) {
				const payload = Object.assign({}, e, {
					fields: (e.fields || [])
						.map((id) => {
							const f = (incoming.fields || []).find((x) => x.id === id);
							return f ? nameToId.get(f.name.toLowerCase()) : null;
						})
						.filter(Boolean)
				});
				const existing = findByTerm(e.term);
				if (existing) {
					for (const c of e.contexts || []) {
						if (!existing.contexts.some((x) => x.text === c.text)) existing.contexts.push(c);
					}
					existing.count = (existing.count || 1) + (e.count || 1) - 1;
				} else {
					delete payload.id;
					add(payload);
				}
			}
		}
		emit();
		await flush();
		return data.entries.length;
	}
	async function clearAll() {
		await backup("before-clear");
		const keepFields = data.fields;
		data.entries = [];
		data.fields = keepFields;
		emit();
		await flush();
	}

	return {
		init,
		compact,
		expand,
		syncData() { return data; },
		applySync(records) {
			data._syncRecords = records;
			data.entries = Object.values(records).filter(r => r.kind === "entry" && r.value).map(r => JSON.parse(JSON.stringify(r.value)));
			data.fields = Object.values(records).filter(r => r.kind === "field" && r.value).map(r => JSON.parse(JSON.stringify(r.value)));
			data = migrate(data);
			saveSoon();
			for (const fn of listeners) { try { fn(); } catch (e) { Zotero.logError(e); } }
		},
		load,
		flush,
		saveSoon,
		backup,
		/** 数据层健康状态：磁盘不可用时 UI 应给出提示而不是空白 */
		health() {
			return {
				diskOK: _diskOK,
				error: _lastError,
				dir: baseDir(),
				file: filePath(),
				ready: !!data
			};
		},
		// prefs
		getPref,
		setPref,
		dataRoot,
		baseDir,
		// events
		onChange,
		// fields
		fields,
		fieldById,
		addField,
		renameField,
		removeField,
		// entries
		entries,
		get,
		findByTerm,
		add,
		update,
		remove,
		removeContext,
		// query
		search,
		sources,
		stats,
		// io
		exportJSON,
		importJSON,
		clearAll,
		// utils
		uid,
		norm,
		clip,
		termKey
	};
})();
