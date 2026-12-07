/* global Zotero, Services, Cc, Ci, ChromeUtils, IOUtils */
/**
 * exporter.js —— 导出 / 导入
 * 支持：CSV（Excel 友好，带 BOM）、JSON（完整备份）、Markdown（按领域分节）、
 *      Anki 制卡文本（正面=词汇 / 背面=释义与上下文）、Zotero 笔记（写入当前库）。
 */
Zotero.Vocab.Exporter = (function () {
	const S = () => Zotero.Vocab.Store;

	/* ---------------- 通用 ---------------- */
	function visible(list) {
		return list.filter((e) => e);
	}
	function fieldNames(entry) {
		return (entry.fields || [])
			.map((id) => {
				const f = S().fieldById(id);
				return f ? f.name : "";
			})
			.filter(Boolean)
			.join(" / ");
	}
	function firstContext(entry) {
		return (entry.contexts && entry.contexts[0]) || {};
	}
	function cite(c) {
		if (!c || !c.title) return "";
		const bits = [c.authors, c.year].filter(Boolean).join(" ");
		return bits ? `${c.title} (${bits})` : c.title;
	}
	function sourceLine(c) {
		if (!c) return "";
		const page = c.pageLabel ? `p.${c.pageLabel}` : "";
		return [cite(c), page].filter(Boolean).join(" ");
	}

	function rows(list) {
		return visible(list).map((e) => {
			const c = firstContext(e);
			return {
				term: e.term,
				reading: e.reading || "",
				pos: e.pos || "",
				definition: e.definition || "",
				note: e.note || "",
				fields: fieldNames(e),
				mastery: e.mastery || 0,
				count: e.count || 1,
				context: c.text || "",
				source: sourceLine(c),
				title: c.title || "",
				page: c.pageLabel || "",
				createdAt: (e.createdAt || "").slice(0, 10),
				updatedAt: (e.updatedAt || "").slice(0, 10)
			};
		});
	}

	/* ---------------- CSV ---------------- */
	function toCSV(list) {
		const header = [
			"词汇",
			"音标/读音",
			"词性",
			"释义",
			"研究领域",
			"熟悉度",
			"收录次数",
			"上下文",
			"来源",
			"页码",
			"笔记",
			"首次收录",
			"最近更新"
		];
		const esc = (v) => {
			const s = v === null || v === undefined ? "" : String(v);
			return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
		};
		const lines = [header.map(esc).join(",")];
		for (const r of rows(list)) {
			lines.push(
				[
					r.term,
					r.reading,
					r.pos,
					r.definition,
					r.fields,
					r.mastery,
					r.count,
					r.context,
					r.source,
					r.page,
					r.note,
					r.createdAt,
					r.updatedAt
				]
					.map(esc)
					.join(",")
			);
		}
		return "\uFEFF" + lines.join("\r\n");
	}

	/* ---------------- Markdown ---------------- */
	function toMarkdown(list) {
		const data = rows(list);
		const out = [`# 生词本导出`, "", `> 共 ${data.length} 条 · 导出时间 ${new Date().toLocaleString()}`, ""];
		const groups = new Map();
		for (const r of data) {
			const key = r.fields || "未分类";
			if (!groups.has(key)) groups.set(key, []);
			groups.get(key).push(r);
		}
		for (const [field, items] of groups) {
			out.push(`## ${field}`, "");
			out.push("| 词汇 | 释义 | 上下文 | 来源 | 熟悉度 |", "| --- | --- | --- | --- | --- |");
			for (const r of items) {
				const cell = (s) =>
					String(s || "")
						.replace(/\|/g, "\\|")
						.replace(/\r?\n/g, " ") || "—";
				out.push(
					`| **${cell(r.term)}** | ${cell(r.definition)} | ${cell(r.context)} | ${cell(r.source)} | ${"●".repeat(
						Number(r.mastery) || 0
					) || "—"} |`
				);
			}
			out.push("");
		}
		return out.join("\n");
	}

	/* ---------------- Anki ---------------- */
	function toAnki(list) {
		return rows(list)
			.map((r) => {
				const front = r.term;
				const back = [r.reading, r.pos, r.definition, r.context, r.source].filter(Boolean).join("<br>");
				return `${front}\t${back}`;
			})
			.join("\n");
	}

	/* ---------------- 纯文本（自测用） ---------------- */
	function toPlain(list) {
		return rows(list)
			.map((r) => `${r.term}\t${r.definition || "（待补充释义）"}`)
			.join("\n");
	}

	/* ---------------- Zotero 笔记 ---------------- */
	function toNoteHTML(list, title) {
		const data = rows(list);
		const groups = new Map();
		for (const r of data) {
			const key = r.fields || "未分类";
			if (!groups.has(key)) groups.set(key, []);
			groups.get(key).push(r);
		}
		let html = `<h1>${escapeHTML(title || "生词本")}</h1><p>共 ${data.length} 条 · ${new Date().toLocaleString()}</p>`;
		for (const [field, items] of groups) {
			html += `<h2>${escapeHTML(field)}</h2><ul>`;
			for (const r of items) {
				html += `<li><strong>${escapeHTML(r.term)}</strong> ${escapeHTML(r.pos)} `;
				if (r.definition) html += `— ${escapeHTML(r.definition)} `;
				if (r.context) html += `<br/><em>${escapeHTML(r.context)}</em>`;
				if (r.source) html += `<br/><span style="color:#666">${escapeHTML(r.source)}</span>`;
				html += `</li>`;
			}
			html += `</ul>`;
		}
		return html;
	}
	function escapeHTML(s) {
		return String(s || "")
			.replace(/&/g, "&amp;")
			.replace(/</g, "&lt;")
			.replace(/>/g, "&gt;");
	}

	/* ---------------- 文件选择器 / 文件保存 ---------------- */
	let _FilePickerCtor = null;
	let _fpResolved = false;

	/**
	 * 取得 Zotero 官方的 FilePicker 类。
	 *
	 * ⚠ 关键兼容点：Zotero 10 基于 Firefox 140，nsIFilePicker.init() 的 parent 必须是
	 * **BrowsingContext**，直接传 window 会抛错并被 catch 静默吞掉 —— 表现就是
	 * 「点了导出却什么都不发生」。Zotero 自家所有窗口脚本（zoteroPane.js /
	 * preferences_*.js / reader.js …）统一用
	 * ChromeUtils.importESModule('chrome://zotero/content/modules/filePicker.mjs') + new FilePicker()，
	 * 由该模块内部处理 browsingContext 并返回字符串路径。此处沿用同一官方做法。
	 */
	function getFilePickerCtor() {
		if (_fpResolved) return _FilePickerCtor;
		_fpResolved = true;
		try {
			const mod = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
			if (mod && mod.FilePicker) _FilePickerCtor = mod.FilePicker;
		} catch (e) {
			Zotero.logError(e);
			Zotero.Vocab.log && Zotero.Vocab.log("FilePicker import failed: " + ((e && e.message) || e));
		}
		return _FilePickerCtor;
	}

	/** 解析一个可用的父窗口（FilePicker.init 收 Window，内部自行取 browsingContext） */
	function parentWindow() {
		const cands = [];
		try {
			cands.push(Services.wm.getMostRecentWindow(null));
		} catch (e) {}
		try {
			cands.push(Zotero.getMainWindow());
		} catch (e) {}
		for (const w of cands) {
			try {
				if (w && w.browsingContext) return w;
			} catch (e) {}
		}
		return cands[0] || null;
	}

	/** 兜底导出目录：<数据目录>/exports */
	function fallbackDir() {
		try {
			const base = S().baseDir();
			if (!base) return null;
			return base + (base.includes("\\") ? "\\" : "/") + "exports";
		} catch (e) {
			return null;
		}
	}

	/**
	 * 用原生 nsIFilePicker 弹窗。
	 * ⚠ Zotero 10 = Firefox 140：init() 的 parent 必须是 **BrowsingContext**，传 window 会抛错；
	 * 这里两种都试，取可用者。
	 * @returns {Promise<{path?:string, cancelled?:boolean, error?:string}>}
	 */
	function openPickerNative(mode, title, defaultName, filterName, ext) {
		return new Promise((resolve) => {
			let fp;
			try {
				fp = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
			} catch (e) {
				Zotero.logError(e);
				return resolve({ error: "无法创建文件选择器" });
			}
			const nsMode = mode === "save" ? Ci.nsIFilePicker.modeSave : Ci.nsIFilePicker.modeOpen;
			let inited = false;
			const w = parentWindow();
			const bc = w && w.browsingContext;
			if (bc) {
				try {
					fp.init(bc, title, nsMode);
					inited = true;
				} catch (e) {
					Zotero.logError(e);
				}
			}
			if (!inited) {
				try {
					fp.init(w, title, nsMode);
					inited = true;
				} catch (e) {
					Zotero.logError(e);
					return resolve({ error: "初始化文件选择器失败" });
				}
			}
			try {
				if (defaultName) fp.defaultString = defaultName;
				if (filterName && ext) {
					fp.appendFilter(filterName, "*." + ext);
					fp.appendFilters(Ci.nsIFilePicker.filterAll);
				}
			} catch (e) {}
			try {
				fp.open((rv) => {
					if (rv !== Ci.nsIFilePicker.returnOK && rv !== Ci.nsIFilePicker.returnReplace) {
						return resolve({ cancelled: true });
					}
					let file = null;
					try {
						file = fp.file;
					} catch (e) {}
					resolve(file ? { path: file.path } : { error: "未能取得所选文件" });
				});
			} catch (e) {
				Zotero.logError(e);
				resolve({ error: "打开文件选择器失败" });
			}
		});
	}

	/** 用 Zotero 官方 FilePicker 模块弹窗；不可用或初始化失败时返回 {fallback:true} */
	function openPickerViaModule(FilePicker, mode, title, defaultName, filterName, ext) {
		return new Promise((resolve) => {
			let fp;
			try {
				fp = new FilePicker();
				fp.init(parentWindow(), title, mode === "save" ? fp.modeSave : fp.modeOpen);
				if (defaultName) fp.defaultString = defaultName;
				if (filterName && ext) {
					try {
						fp.appendFilter(filterName, "*." + ext);
					} catch (e) {}
				}
			} catch (e) {
				Zotero.logError(e);
				Zotero.Vocab.log && Zotero.Vocab.log("FilePicker create/init failed: " + ((e && e.message) || e));
				return resolve({ fallback: true });
			}
			fp.show()
				.then((rv) => {
					if (rv !== fp.returnOK && rv !== fp.returnReplace) return resolve({ cancelled: true });
					let path = null;
					try {
						path = fp.file;
					} catch (e) {}
					resolve(path ? { path: String(path) } : { error: "未能取得所选文件路径" });
				})
				.catch((e) => {
					Zotero.logError(e);
					Zotero.Vocab.log && Zotero.Vocab.log("FilePicker.show failed: " + ((e && e.message) || e));
					resolve({ error: "文件选择器出错：" + ((e && e.message) || e) });
				});
		});
	}

	/**
	 * 弹出系统文件选择器：优先用 Zotero 官方 FilePicker 模块，初始化失败再退原生 nsIFilePicker。
	 * @param {"save"|"open"} mode
	 * @returns {Promise<{path?:string, cancelled?:boolean, error?:string}>}
	 */
	async function openPicker(mode, title, defaultName, filterName, ext) {
		const FilePicker = getFilePickerCtor();
		if (FilePicker) {
			const r = await openPickerViaModule(FilePicker, mode, title, defaultName, filterName, ext);
			if (!r || !r.fallback) return r;
		}
		return await openPickerNative(mode, title, defaultName, filterName, ext);
	}

	/** 写文本到磁盘：优先 Zotero.File（吃字符串路径），退 IOUtils 字节写入 */
	async function writeTextFile(path, text) {
		try {
			await Zotero.File.putContentsAsync(path, text);
			return true;
		} catch (e) {
			Zotero.logError(e);
		}
		try {
			await IOUtils.write(path, new TextEncoder().encode(text));
			return true;
		} catch (e) {
			Zotero.logError(e);
			return false;
		}
	}

	async function saveText(text, defaultName, filterName, ext) {
		const res = await openPicker("save", "导出生词本", defaultName, filterName, ext);
		if (res.cancelled) return null;

		let target = null;
		if (res.path) {
			target = res.path.toLowerCase().endsWith("." + ext) ? res.path : res.path + "." + ext;
		} else {
			// 文件选择器不可用 → 兜底写到 <数据目录>/exports/，绝不静默失败
			const dir = fallbackDir();
			if (!dir) {
				safeToast("导出失败：" + (res.error || "无法打开保存对话框"));
				return null;
			}
			try {
				await IOUtils.makeDirectory(dir, { ignoreExisting: true });
			} catch (e) {}
			const sep = dir.includes("\\") ? "\\" : "/";
			target = dir + sep + defaultName;
			Zotero.Vocab.log &&
				Zotero.Vocab.log("picker unavailable (" + res.error + "); fallback -> " + target);
		}

		const ok = await writeTextFile(target, text);
		if (!ok) {
			safeToast("导出失败：写入文件出错（" + target + "）");
			return null;
		}
		return target;
	}

	function safeToast(msg) {
		try {
			if (Zotero.Vocab && Zotero.Vocab.Capture && Zotero.Vocab.Capture.toast) {
				Zotero.Vocab.Capture.toast(msg);
				return;
			}
		} catch (e) {}
		try {
			Zotero.logError(msg);
		} catch (e) {}
	}

	async function exportAs(format, list) {
		const items = list && list.length ? list : S().entries();
		const stamp = new Date().toISOString().slice(0, 10);
		let target = null;
		switch (format) {
			case "csv":
				target = await saveText(toCSV(items), `生词本-${stamp}.csv`, "CSV", "csv");
				break;
			case "md":
				target = await saveText(toMarkdown(items), `生词本-${stamp}.md`, "Markdown", "md");
				break;
			case "anki":
				target = await saveText(toAnki(items), `生词本-Anki-${stamp}.txt`, "Anki 文本", "txt");
				break;
			case "txt":
				target = await saveText(toPlain(items), `生词本-${stamp}.txt`, "文本", "txt");
				break;
			case "json":
				target = await saveText(await S().exportJSON(), `生词本-${stamp}.json`, "JSON", "json");
				break;
			case "note":
				return await saveAsNote(items);
			default:
				return null;
		}
		if (target) safeToast("已导出到：" + target);
		return target;
	}

	async function saveAsNote(items) {
		try {
			const html = toNoteHTML(items, "生词本 · " + new Date().toISOString().slice(0, 10));
			const collectionKey = S().getPref("noteTargetCollection");
			let collection = null;
			if (collectionKey) {
				collection = Zotero.Collections.getByLibraryAndKey(Zotero.Libraries.userLibraryID, collectionKey);
			}
			const item = new Zotero.Item("note");
			item.libraryID = Zotero.Libraries.userLibraryID;
			item.setNote(html);
			if (collection) item.addToCollection(collection.id);
			await item.saveTx();
			Zotero.Vocab.Capture.toast("已生成 Zotero 笔记：" + item.getNoteTitle());
			return "note:" + item.key;
		} catch (e) {
			Zotero.logError(e);
			return null;
		}
	}

	async function importFromFile() {
		const res = await openPicker("open", "导入生词本 JSON", null, "JSON", "json");
		if (res.cancelled) return null;
		if (!res.path) {
			safeToast("导入失败：" + (res.error || "未选择文件"));
			return null;
		}
		try {
			let text = null;
			try {
				// 优先 Zotero.File（把字符串路径转成 nsIFile 再读）
				const f = Zotero.File.pathToFile ? Zotero.File.pathToFile(res.path) : null;
				text = await Zotero.File.getContentsAsync(f || res.path);
			} catch (e) {
				Zotero.logError(e);
				const raw = await IOUtils.read(res.path);
				text = typeof raw === "string" ? raw : new TextDecoder("utf-8").decode(raw);
			}
			const n = await S().importJSON(text, "merge");
			safeToast(`已导入，当前共 ${n} 条词条`);
			Zotero.Vocab.Window.refresh();
			return n;
		} catch (e) {
			Zotero.logError(e);
			safeToast("导入失败：" + ((e && e.message) || e));
			return null;
		}
	}

	return {
		toCSV,
		toMarkdown,
		toAnki,
		toPlain,
		toNoteHTML,
		exportAs,
		importFromFile,
		rows
	};
})();
