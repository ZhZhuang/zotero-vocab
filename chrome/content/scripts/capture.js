/* global Zotero, Services */
/**
 * capture.js —— 阅读器划选 → 收藏
 *
 * 三条入口：
 *   1) 阅读器划选浮层注入「加入生词本」菜单项（PDF / EPUB / 网页快照通用）
 *   2) 全局快捷键（默认 Ctrl+Alt+W，可在首选项中修改）
 *   3) 主窗口「工具」菜单 → 手动新增词条
 *
 * 上下文句子抽取策略（多层兜底，不依赖任何翻译服务）：
 *   a) 取阅读器为当前划选生成的临时批注文本；
 *   b) 取阅读器 iframe 的 DOM Selection，并把选区向两端扩展到句读边界；
 *   c) 取所在文本块（PDF 文本层整页 / EPUB 段落）的文本后按句读切分，命中划选词的那句即为上下文。
 */
Zotero.Vocab.Capture = (function () {
	const listeners = [];
	const hooked = new WeakSet();
	let pollTimer = null;

	/* ------------------------------------------------------------------ *
	 * 生命周期
	 * ------------------------------------------------------------------ */
	/**
	 * Zotero 8+ 的 registerEventListener 不再返回 ID，
	 * 注销时必须原样回传 (type, handler)，因此需要自行保存这对值。
	 * 第三个参数传插件 ID，Zotero 会在插件关闭时自动清理，避免残留监听。
	 */
	function on(type, handler) {
		try {
			Zotero.Reader.registerEventListener(type, handler, Zotero.Vocab.id);
			listeners.push({ type, handler });
		} catch (e) {
			Zotero.logError(e);
		}
	}

	function init() {
		if (Zotero.Reader && typeof Zotero.Reader.registerEventListener === "function") {
			// 划选浮层：主入口
			on("renderTextSelectionPopup", (event) => onSelectionPopup(event));
			// 以下事件仅用于「借机」拿到 reader 实例以挂载快捷键
			for (const type of ["renderToolbar", "renderSidebarAnnotationHeader"]) {
				on(type, (event) => hookReader(event));
			}
		}
		// 兜底：兜住所有已经打开 / 尚未触发上述事件的阅读器
		pollTimer = setInterval(hookAllReaders, 3000);
		hookAllReaders();
	}

	function uninit() {
		for (const { type, handler } of listeners) {
			try {
				Zotero.Reader.unregisterEventListener(type, handler);
			} catch (e) {}
		}
		listeners.length = 0;
		if (pollTimer) clearInterval(pollTimer);
		pollTimer = null;
	}

	/* ------------------------------------------------------------------ *
	 * 阅读器实例发现与快捷键挂载
	 * ------------------------------------------------------------------ */
	function allReaders() {
		try {
			if (Zotero.Reader._readers) return Zotero.Reader._readers.slice();
		} catch (e) {}
		return [];
	}

	function getReaderWindow(reader) {
		const paths = [
			() => reader._internalReader?._primaryView?._iframeWindow,
			() => reader._internalReader?._iframeWindow,
			() => reader._iframeWindow,
			() => reader._internalReader?._primaryView?._iframe?.contentWindow
		];
		for (const p of paths) {
			try {
				const w = p();
				if (w && w.document) return w;
			} catch (e) {}
		}
		return null;
	}

	function hookAllReaders() {
		for (const reader of allReaders()) {
			const win = getReaderWindow(reader);
			if (!win || hooked.has(win)) continue;
			hooked.add(win);
			win.document.addEventListener("keydown", onKeyDown, true);
		}
	}

	function hookReader(event) {
		if (!event || !event.reader) return;
		const win = getReaderWindow(event.reader);
		if (!win || hooked.has(win)) return;
		hooked.add(win);
		win.document.addEventListener("keydown", onKeyDown, true);
	}

	function parseShortcut(str) {
		const parts = String(str || "")
			.toLowerCase()
			.split("+")
			.map((s) => s.trim())
			.filter(Boolean);
		return {
			ctrl: parts.includes("ctrl") || parts.includes("control"),
			alt: parts.includes("alt"),
			shift: parts.includes("shift"),
			meta: parts.includes("meta") || parts.includes("cmd"),
			key: parts.filter((p) => !["ctrl", "control", "alt", "shift", "meta", "cmd"].includes(p)).pop() || ""
		};
	}

	function onKeyDown(ev) {
		if (ev.repeat) return;
		const sc = parseShortcut(Zotero.Vocab.Store.getPref("shortcut"));
		if (!sc.key) return;
		if (ev.key.toLowerCase() !== sc.key.toLowerCase()) return;
		if (!!sc.ctrl !== !!(ev.ctrlKey || ev.metaKey)) return;
		if (!!sc.alt !== ev.altKey) return;
		if (!!sc.shift !== ev.shiftKey) return;
		ev.preventDefault();
		ev.stopPropagation();
		captureFromActiveReader();
	}

	/* ------------------------------------------------------------------ *
	 * 划选浮层菜单
	 * ------------------------------------------------------------------ */
	function onSelectionPopup({ reader, doc, params, append }) {
		try {
			hookReader({ reader });
			const item = doc.createElement("div");
			item.className = "vocab-popup-item";
			item.setAttribute("role", "button");
			item.setAttribute("tabindex", "0");
			item.textContent = "＋ 加入生词本";
			const run = (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				captureFromReader(reader, params);
			};
			item.addEventListener("click", run);
			item.addEventListener("keydown", (ev) => {
				if (ev.key === "Enter" || ev.key === " ") run(ev);
			});
			append(item);
		} catch (e) {
			Zotero.logError(e);
		}
	}

	/* ------------------------------------------------------------------ *
	 * 采集
	 * ------------------------------------------------------------------ */
	function activeReader() {
		try {
			const win = Zotero.getMainWindow();
			const tabs = win && win.Zotero_Tabs;
			if (tabs && typeof Zotero.Reader.getByTabID === "function") {
				const id = tabs.selectedID;
				if (id && id.startsWith("reader")) {
					const r = Zotero.Reader.getByTabID(id);
					if (r) return r;
				}
			}
		} catch (e) {}
		const list = allReaders();
		return list.length ? list[list.length - 1] : null;
	}

	async function captureFromActiveReader() {
		const reader = activeReader();
		if (!reader) {
			toast("请先在阅读器中打开一篇文献");
			return;
		}
		await captureFromReader(reader, null);
	}

	async function captureFromReader(reader, params) {
		const term = getSelectedText(reader, params);
		if (!term) {
			toast("未检测到划选文本");
			return null;
		}
		const context = await buildContext(reader, params, term);
		return addCaptured({ term, context });
	}

	function getSelectedText(reader, params) {
		const candidates = [
			() => params?.annotation?.text,
			() => params?.text,
			() => params?.selectedText,
			() => getReaderWindow(reader)?.getSelection()?.toString(),
			() => reader?._internalReader?.getSelectedText?.(),
			() => reader?.getSelectedText?.()
		];
		for (const c of candidates) {
			try {
				const t = Zotero.Vocab.Store.norm(c());
				if (t) return t;
			} catch (e) {}
		}
		return "";
	}

	async function buildContext(reader, params, term) {
		const win = getReaderWindow(reader);
		const text = win ? extractSentence(win, term) : "";
		const pageLabel =
			params?.annotation?.pageLabel ||
			params?.pageLabel ||
			getPageLabel(reader) ||
			"";
		const meta = await getSourceMeta(reader);
		const position = params?.annotation?.position;
		const location = position ? { position: JSON.parse(JSON.stringify(position)) } : null;
		return Object.assign({ text, pageLabel, location }, meta);
	}

	function getPageLabel(reader) {
		const paths = [
			() => reader.state?.pageLabel,
			() => reader._internalReader?.state?.pageLabel,
			() => reader._internalReader?._primaryView?.state?.pageLabel
		];
		for (const p of paths) {
			try {
				const v = p();
				if (v) return String(v);
			} catch (e) {}
		}
		try {
			const idx = reader.state?.pageIndex ?? reader._internalReader?.state?.pageIndex;
			if (typeof idx === "number") return String(idx + 1);
		} catch (e) {}
		return "";
	}

	/** 文献来源信息：即使附件日后被删除，生词本里仍保留题名 / 作者 / 年份 */
	async function getSourceMeta(reader) {
		const out = { itemID: null, libraryID: null, key: "", title: "", authors: "", year: "" };
		let item = null;
		try {
			const id = reader.itemID ?? reader._itemID ?? reader._internalReader?.itemID;
			if (id) item = Zotero.Items.get(id);
		} catch (e) {}
		if (!item) return out;
		const parent = item.parentItem || null;
		const src = parent || item;
		out.attachmentID = item.id;
		out.attachmentKey = item.key;
		out.itemID = src.id;
		out.libraryID = src.libraryID;
		out.key = src.key;
		try {
			out.title = src.getDisplayTitle ? src.getDisplayTitle() : src.getField("title");
		} catch (e) {}
		try {
			const creators = (src.getCreators ? src.getCreators() : []) || [];
			const names = creators.slice(0, 3).map((c) => c.lastName || `${c.firstName || ""} ${c.lastName || ""}`.trim());
			out.authors = names.join(", ") + (creators.length > 3 ? " 等" : "");
		} catch (e) {}
		try {
			const date = src.getField("date") || "";
			const m = String(date).match(/(1[5-9]|20|21)\d{2}/);
			out.year = m ? m[0] : "";
		} catch (e) {}
		return out;
	}

	/* ------------------------------------------------------------------ *
	 * 上下文句子抽取
	 * ------------------------------------------------------------------ */
	const SENT_END = /[.!?。！？；;]/;
	const ABBREV = /(^|\s)(et|al|e\.g|i\.e|cf|Fig|fig|No|Dr|Mr|vs|etc|approx|vol|pp)\.?$/i;

	function clean(s) {
		return String(s || "")
			// PDF 文本层常见的换行与连字符断词
			.replace(/-\s*\n\s*/g, "")
			.replace(/\s*\n\s*/g, " ")
			.replace(/\s+/g, " ")
			.trim();
	}

	/** 找到包含选中词的那个「文本块」：PDF 文本层整页 / EPUB 段落，长度适中即可 */
	function findBlock(node, doc) {
		let el = node && node.nodeType === 3 ? node.parentNode : node;
		if (!el) return null;
		let best = el;
		while (el && el !== doc.body) {
			const len = (el.textContent || "").length;
			if (len > 200 && len < 6000) {
				best = el;
				break;
			}
			best = el;
			el = el.parentElement;
		}
		return best;
	}

	function extractSentence(win, term) {
		try {
			const sel = win.getSelection();
			const doc = win.document;
			if (sel && !sel.isCollapsed && sel.rangeCount) {
				const range = sel.getRangeAt(0);
				const block = findBlock(range.commonAncestorContainer, doc);
				if (block) {
					const full = clean(block.textContent);
					const selected = clean(sel.toString());
					const idx = full.toLowerCase().indexOf(clean(selected).toLowerCase());
					if (idx >= 0) {
						return sliceSentence(full, idx, selected.length, clean(term));
					}
					const byTerm = full.toLowerCase().indexOf(clean(term).toLowerCase());
					if (byTerm >= 0) return sliceSentence(full, byTerm, clean(term).length, clean(term));
					return clipMid(full, clean(term));
				}
			}
		} catch (e) {
			Zotero.logError(e);
		}
		return "";
	}

	/** 从命中位置向两侧扩展到句读边界 */
	function sliceSentence(full, start, len, term) {
		let l = start;
		let r = start + len;
		let guard = 0;
		while (l > 0 && guard++ < 4000) {
			const ch = full[l - 1];
			if (SENT_END.test(ch) && !ABBREV.test(full.slice(Math.max(0, l - 12), l))) break;
			l--;
		}
		guard = 0;
		while (r < full.length && guard++ < 4000) {
			const ch = full[r];
			if (SENT_END.test(ch) && !ABBREV.test(full.slice(Math.max(0, r - 12), r + 1))) {
				r++;
				break;
			}
			r++;
		}
		let sentence = full.slice(l, r).trim();
		// 句首若是小写残片，向前再补一个词，避免截出无意义片段
		if (/^[a-z]/.test(sentence) && l > 0) {
			const prev = full.slice(Math.max(0, l - 40), l);
			const words = prev.split(" ");
			sentence = (words.length > 1 ? words[words.length - 1] : words[0]) + sentence;
		}
		const max = Number(Zotero.Vocab.Store.getPref("contextMaxLen", "int")) || 480;
		if (sentence.length > max) sentence = clipAround(sentence, term, max);
		return highlight(sentence, term);
	}

	function clipAround(sentence, term, max) {
		const i = sentence.toLowerCase().indexOf(String(term).toLowerCase());
		if (i < 0) return sentence.slice(0, max - 1) + "…";
		const half = Math.floor(max / 2);
		const start = Math.max(0, i - half);
		return (start > 0 ? "…" : "") + sentence.slice(start, start + max - 1) + "…";
	}

	function clipMid(full, term) {
		const i = full.toLowerCase().indexOf(String(term).toLowerCase());
		if (i < 0) return full.slice(0, 300);
		return clipAround(full, term, 480);
	}

	/** 在上下文句子中给目标词打标记，便于导出与复习时快速定位 */
	function highlight(sentence, term) {
		return sentence; // 数据层保持纯文本，高亮在渲染层完成
	}

	/* ------------------------------------------------------------------ *
	 * 一键收录（不弹窗、不打断阅读）
	 * ------------------------------------------------------------------ */
	/**
	 * 仅当在线翻译未拿到结果时，才把上下文原句作为释义兜底（保证词条非空、可溯源）。
	 * 正常路径下释义由 translate.js 的百度翻译（国内直连）生成的中文译文填充。
	 */
	function autoDefinition(context) {
		if (!Zotero.Vocab.Store.getPref("autoDefinition", "bool")) return "";
		return context && context.text ? String(context.text) : "";
	}

	async function addCaptured(payload) {
		const term = Zotero.Vocab.Store.norm(payload && payload.term);
		if (!term) {
			toast("未检测到划选文本");
			return null;
		}
		const context = (payload && payload.context) || null;

		// 兜底释义：离线 / 接口被墙 / 超时时的降级值（上下文原句或空）。
		// 先立刻用它入库并反馈，绝不因联网而卡住收藏流程。
		const fallback = autoDefinition(context);
		let res = null;
		try {
			res = Zotero.Vocab.Store.add({ term, context, definition: fallback });
		} catch (e) {
			Zotero.logError(e);
			toast("收录失败：" + ((e && e.message) || e));
			return null;
		}
		if (!res) return null;

		toast(
			res.merged
				? `《${res.entry.term}》再次收录（第 ${res.entry.count} 次）`
				: `已收录《${res.entry.term}》`
		);
		// 立即落盘并让结果可验证：防抖保存有 800ms 延迟，
		// 期间若 Zotero 被关闭（或数据层出问题）词条就丢了。
		try {
			await Zotero.Vocab.Store.flush();
			const n = Zotero.Vocab.Store.entries().length;
			Zotero.Vocab.log &&
				Zotero.Vocab.log(
					`addCaptured OK term="${res.entry.term}" merged=${res.merged} total=${n}`
				);
		} catch (e) {}
		refreshWindow();

		// 在线翻译：仅在「添加」时调用一次免费接口，把选中词译成中文回填到释义。
		// 关键点：放到后台异步执行，不阻塞收藏反馈；回来后只在释义仍是兜底句/空值时覆盖，
		// 以免覆盖用户手改或已存在的译文。生词本展示时只读取已存释义，不再联网。
		const translateEnabled =
			Zotero.Vocab.Store.getPref("autoTranslate", "bool") &&
			Zotero.Vocab.Translate &&
			typeof Zotero.Vocab.Translate.translate === "function";
		const storedDef = res.entry.definition;
		const stillFallback = storedDef === fallback;
		// 新词必翻；已存在但仍是兜底句（比如上次离线没翻成）也补翻；已有真实译文则跳过。
		if (translateEnabled && (!res.merged || stillFallback)) {
			fetchDefinitionAsync(term, res.entry.id, storedDef);
		}
		return res;
	}

	/**
	 * 后台异步翻译并在成功后回填释义。
	 * @param {string} term       待翻译词汇
	 * @param {string} entryId    词条 id（用于回填）
	 * @param {string} baselineDef 添加时存入的释义（兜底句或空）——仅在未被改动时覆盖
	 */
	function fetchDefinitionAsync(term, entryId, baselineDef) {
		if (!Zotero.Vocab.Translate || typeof Zotero.Vocab.Translate.translate !== "function") return;
		Zotero.Vocab.Translate.translate(term, "zh-CN", "auto")
			.then((def) => {
				if (!def) return;
				const cur = Zotero.Vocab.Store.get(entryId);
				if (!cur) return;
				// 仅在释义仍是当初写入的兜底值（用户未改、未被翻过）时覆盖，
				// 避免覆盖用户手改的释义或已存在的译文。
				if (cur.definition === baselineDef) {
					Zotero.Vocab.Store.update(entryId, { definition: def });
					Zotero.Vocab.log &&
						Zotero.Vocab.log(`definition patched: ${term} -> ${def}`);
					refreshWindow();
				}
			})
			.catch((e) => {
				Zotero.Vocab.log &&
					Zotero.Vocab.log("translate(bg) failed: " + ((e && e.message) || e));
			});
	}

	/** 手动新增：只问词汇本身，其余照旧自动填充 */
	function addManual() {
		const input = { value: "" };
		const win = Zotero.getMainWindow();
		if (!win) return null;
		const ok = Services.prompt.prompt(win, "新增生词", "词汇 / 术语", input, "");
		if (!ok) return null;
		return addCaptured({ term: input.value, context: null });
	}

	function refreshWindow() {
		try {
			if (Zotero.Vocab.Window && typeof Zotero.Vocab.Window.refresh === "function") {
				Zotero.Vocab.Window.refresh();
			}
		} catch (e) {}
	}

	function toast(text) {
		if (!Zotero.Vocab.Store.getPref("showToast", "bool")) return;
		try {
			const pw = new Zotero.ProgressWindow();
			pw.changeHeadline("生词本");
			const icon = "chrome://vocab/content/vocab.svg";
			const prog = new pw.ItemProgress(icon, text);
			prog.setProgress(100);
			pw.show();
			pw.startCloseTimer(2200);
		} catch (e) {
			Zotero.debug("[vocab] " + text);
		}
	}

	return {
		init,
		uninit,
		captureFromActiveReader,
		captureFromReader,
		addCaptured,
		addManual,
		getSourceMeta,
		toast,
		_extractSentence: extractSentence
	};
})();
